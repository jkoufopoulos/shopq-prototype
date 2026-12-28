"""
Field Extractor - Extract structured data from returnable purchase emails.

Stage 3 of the extraction pipeline. Uses hybrid LLM + rules approach:
- LLM extracts core fields (merchant, items, dates, amounts)
- Rules compute return_by_date from merchant_rules.yaml
- Regex patterns extract order numbers, tracking links

Cost: ~$0.0002 per email (Gemini Flash)
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timedelta
from typing import Any

from pydantic import (
    BaseModel,
    ConfigDict,
    ValidationError,
    ValidationInfo,
    ValidatorFunctionWrapHandler,
    field_validator,
)
from pydantic import Field as PydanticField

from reclaim.config import (
    GENERIC_ITEM_SUMMARY_PHRASES,
    PIPELINE_BODY_TRUNCATION,
    PIPELINE_DATE_WINDOW_DAYS,
    PIPELINE_DEFAULT_RETURN_DAYS,
    PIPELINE_ORDER_NUM_MAX_LEN,
    PIPELINE_ORDER_NUM_MIN_LEN,
)
from reclaim.llm.prompts import load_prompt
from reclaim.observability.logging import describe_error, get_logger
from reclaim.observability.telemetry import counter, log_event
from reclaim.returns.models import ReturnConfidence
from reclaim.returns.types import ExtractedFields
from reclaim.utils.redaction import redact_pii

logger = get_logger(__name__)


def _use_llm() -> bool:
    """Check LLM feature flag at call time (not import time).

    Reads env var fresh to avoid stale cache when dotenv loads after module import.
    """
    return os.getenv("RECLAIM_USE_LLM", os.getenv("SHOPQ_USE_LLM", "false")).lower() == "true"


# Numbers the model wrote as text, such as "$1,299.00" or "30 days".
_NUMBER_IN_TEXT = {
    "amount": re.compile(r"\D*?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})?\D*"),
    "return_window_days": re.compile(r"\D*?(\d{1,3})[\s-]*days?\b\D*", re.IGNORECASE),
}

# What an order is called if the email doesn't say what was bought.
UNNAMED_ITEM = "Purchase"

# Without these the store's default applies, which can be later than the real deadline.
_NEVER_LEFT_OUT = {"explicit_return_by", "return_window_days"}


class LLMExtractionSchema(BaseModel):
    """Schema for LLM extraction response."""

    model_config = ConfigDict(coerce_numbers_to_str=True)  # some order numbers are all digits

    merchant_name: str | None = PydanticField(description="Merchant/retailer name")
    item_summary: str | None = PydanticField(description="Brief description of items purchased")
    order_number: str | None = PydanticField(default=None, description="Order/confirmation number")
    amount: float | None = PydanticField(default=None, description="Total purchase amount")
    currency: str = PydanticField(default="USD", description="Currency code")
    order_date: str | None = PydanticField(default=None, description="Order date (YYYY-MM-DD)")
    delivery_date: str | None = PydanticField(
        default=None, description="Delivery/shipped date (YYYY-MM-DD)"
    )
    explicit_return_by: str | None = PydanticField(
        default=None, description="Explicit return-by date if mentioned (YYYY-MM-DD)"
    )
    return_window_days: int | None = PydanticField(
        default=None, description="Return window in days if mentioned (e.g., 30 for '30 days')"
    )
    return_policy_quote: str | None = PydanticField(
        default=None, description="Verbatim quote from email mentioning return policy/deadline"
    )

    @field_validator("*", mode="wrap")
    @classmethod
    def _read_or_leave_out(
        cls, value: Any, handler: ValidatorFunctionWrapHandler, info: ValidationInfo
    ) -> Any:
        """Leave out an optional field that can't be read, instead of failing.

        Failing costs the whole answer: the email is retried, and if the model
        keeps answering like this, the order never shows up. A deadline that is
        there but can't be read does fail, because a guess can be too late.
        """
        name = str(info.field_name)
        field = cls.model_fields[name]
        if field.is_required():
            return handler(value)
        if value is None:
            return field.default
        try:
            return handler(value)
        except ValidationError:
            logger.warning("Odd value for %s in the AI's answer", name)
            pattern = _NUMBER_IN_TEXT.get(name)
            number = pattern.fullmatch(str(value)) if pattern else None
            if number is None:
                if name in _NEVER_LEFT_OUT:
                    raise
                return field.default
            return handler("".join(number.groups(default="")).replace(",", ""))


# Gemini structured output schema
EXTRACTOR_RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "merchant_name": {
            "type": "string",
            "nullable": True,
            "description": "Retailer or store name (e.g. Amazon, Target, Nike)",
        },
        "item_summary": {
            "type": "string",
            "nullable": True,
            "description": "Actual product names purchased, comma-separated. null if no specific product name found.",
        },
        "order_number": {
            "type": "string",
            "nullable": True,
            "description": "Order or confirmation number. null if not visible in the email.",
        },
        "amount": {
            "type": "number",
            "nullable": True,
            "description": "Total purchase amount as a number, no currency symbol. null if not stated.",
        },
        "currency": {
            "type": "string",
            "description": "ISO currency code, default USD",
        },
        "order_date": {
            "type": "string",
            "nullable": True,
            "description": "Date the order was placed in YYYY-MM-DD format. null if not stated.",
        },
        "delivery_date": {
            "type": "string",
            "nullable": True,
            "description": "Expected or actual delivery date in YYYY-MM-DD format. null if not stated.",
        },
        "explicit_return_by": {
            "type": "string",
            "nullable": True,
            "description": "Return deadline date in YYYY-MM-DD format. Only if the email states a specific date. null otherwise.",
        },
        "return_window_days": {
            "type": "integer",
            "nullable": True,
            "description": "Number of days for returns if mentioned (e.g. 30 for '30-day returns'). null if not stated.",
        },
        "return_policy_quote": {
            "type": "string",
            "nullable": True,
            "description": "Verbatim quote from the email about return policy. Copy exact text. null if no return info.",
        },
    },
    "required": ["merchant_name", "item_summary"],
    "propertyOrdering": [
        "merchant_name",
        "item_summary",
        "order_number",
        "amount",
        "currency",
        "order_date",
        "delivery_date",
        "explicit_return_by",
        "return_window_days",
        "return_policy_quote",
    ],
}


class ReturnFieldExtractor:
    """
    Extract structured fields from returnable purchase emails.

    Combines LLM extraction with rules-based computation for return_by_date.
    """

    # Regex patterns for common fields. The first match that has a digit counts.
    ORDER_NUMBER_PATTERNS = [
        # Amazon-specific format (most specific, check first)
        r"#([0-9]{3}-[0-9]{7}-[0-9]{7})",
        # "ORDER NUMBER [#51596895]", "Order No. #51187" or "Order ID: ABC123". Of
        # "2026/12345" this would only get the year.
        r"(?:order|confirmation)\s+(?:number|num|no|id)\b\.?\s*:?\s*\[?#?\s*"
        r"([A-Z0-9][-A-Z0-9]{3,24})\b(?!/)",
        # "Order #ABC123" or "Order #: ABC123" (requires # delimiter)
        r"order\s*#\s*:?\s*([A-Z0-9][-A-Z0-9]{3,24})",
        # "Confirmation #ABC123" or "Confirmation: ABC123"
        r"confirmation\s*[#:]\s*([A-Z0-9][-A-Z0-9]{3,24})",
        # "Trans: 67082" or "Transaction #67082"
        r"trans(?:action)?\s*[#:]\s*([A-Z0-9][-A-Z0-9]{3,24})",
        # "Your order 53553265397 has shipped". Not a phone number ("to order 800…"),
        # a year, a date or an amount.
        r"(?<!to )\border\s+(?!20\d\d\b|\d{1,4}-\d{1,2}-\d{1,4}\b)"
        r"((?=(?:[A-Z-]*\d){4})[A-Z0-9][-A-Z0-9]{3,24})\b(?![/.,]\d)",
        # "Updated Shipping Address for 1P8QCX0" — order number after "for"
        r"(?:for|regarding|re:?)\s+#?\s*([A-Z0-9][-A-Z0-9]{4,24})\s*$",
    ]

    TRACKING_LINK_PATTERNS = [
        r"(https?://[^\s]*(?:track|tracking|shipment)[^\s]*)",
        r"(https?://[^\s]*(?:ups|fedex|usps|dhl)[^\s]*)",
    ]

    RETURN_PORTAL_PATTERNS = [
        r"(https?://[^\s]*(?:return|refund)[^\s]*)",
    ]

    def __init__(self, merchant_rules: dict | None = None):
        """
        Initialize extractor with merchant rules.

        Args:
            merchant_rules: Dict from merchant_rules.yaml with return windows
        """
        self.merchant_rules = merchant_rules or {}
        # CODE-011: Model is now obtained from shared singleton

    def _call_llm_with_retry(
        self,
        prompt: str,
        system_instruction: str | None = None,
        response_schema: dict | None = None,
    ) -> str:
        """Call LLM with retry logic and timeout.

        CODE-003: Delegates to shared call_llm() with extractor-specific counter prefix.
        """
        from reclaim.llm.retry import call_llm

        return call_llm(
            prompt,
            counter_prefix="extractor",
            system_instruction=system_instruction,
            response_schema=response_schema,
        )

    # Common garbage values the LLM or regex may extract as order numbers
    _GARBAGE_ORDER_WORDS = frozenset(
        {
            "confirmation",
            "tracking",
            "order",
            "number",
            "receipt",
            "invoice",
            "shipping",
            "delivery",
            "purchase",
            "unknown",
            "none",
            "n/a",
            "null",
        }
    )

    @staticmethod
    def _unmask_order_number(order_num: str | None, text: str) -> str | None:
        """Find the order number that redact_pii() hid from Gemini.

        Gemini sees "[PHONE]8" for 53512345678 and answers with that. The email
        has the real number. A number that is hidden whole stays unknown, because
        the shop's phone number looks the same.
        """
        if not order_num or "[" not in order_num:
            return order_num
        if not any(c.isdigit() for c in order_num):
            return None

        fitting = {
            token
            for token in re.findall(r"[A-Z0-9][\w/-]*", text, re.IGNORECASE)
            if len(token) <= PIPELINE_ORDER_NUM_MAX_LEN
            and redact_pii(token) == order_num.strip(" #")
        }
        return fitting.pop() if len(fitting) == 1 else None

    @staticmethod
    def _validate_order_number(order_num: str | None) -> str | None:
        """Validate and clean an extracted order number.

        Rejects:
        - None / empty
        - Common words (CONFIRMATION, TRACKING, etc.)
        - Strings with no digits
        - Too short (<3 chars) or too long (>40 chars)
        - Leading/trailing dashes
        """
        if not order_num:
            return None

        cleaned = order_num.strip().strip("-").strip()

        if (
            not cleaned
            or len(cleaned) < PIPELINE_ORDER_NUM_MIN_LEN
            or len(cleaned) > PIPELINE_ORDER_NUM_MAX_LEN
        ):
            return None

        # Reject what redact_pii() left of a number that looks like a phone number.
        # Two orders with the same mask would be merged into one.
        if "[" in cleaned or re.fullmatch(r"(?:PHONE|CARD|SSN|ZIP)\d*", cleaned):
            return None

        # Reject if it's a common word
        if cleaned.lower() in ReturnFieldExtractor._GARBAGE_ORDER_WORDS:
            return None

        # Reject if no digits at all
        if not any(c.isdigit() for c in cleaned):
            return None

        return cleaned

    def extract(
        self,
        from_address: str,
        subject: str,
        body: str,
        merchant_domain: str,
        received_at: datetime | None = None,
        original: tuple[str, str] | None = None,
    ) -> ExtractedFields:
        """
        Extract all fields from a purchase email.

        Args:
            from_address: Email sender
            subject: Email subject
            body: Email body text
            merchant_domain: Sender domain (for merchant rule lookup)
            received_at: When the email was received (fallback anchor date)
            original: Subject and body as they were before links and the customer
                were removed. Never sent to the AI. Order numbers and links are
                looked up in them.

        Returns:
            ExtractedFields with all available data

        Raises:
            Exception: If the LLM call fails or its answer can't be used. Going
                on without it would give an order that never gets a deadline.

        Side Effects:
            - Calls Gemini API if USE_LLM is true
            - Logs extraction events
        """
        # Start with rules-based extraction
        original_subject, original_body = original or (subject, body)
        rules_fields = self._extract_with_rules(original_body, original_subject)

        # LLM extraction for complex fields
        if _use_llm():
            try:
                llm_fields = self._extract_with_llm(from_address, subject, body, received_at)
                counter("returns.extractor.llm_success")
            except Exception as e:
                logger.warning("LLM extraction failed: %s", e)
                counter("returns.extractor.llm_error")
                raise
        else:
            llm_fields = {}
            counter("returns.extractor.llm_disabled")

        # Merge results (LLM takes precedence for text fields)
        merchant = llm_fields.get("merchant_name") or self._guess_merchant(from_address, subject)

        # GitHub issue #5: `llm_fields.get("item_summary") or fallback()` used to
        # treat "LLM ran and explicitly found no product name" (a legitimate
        # null the prompt allows) identically to "LLM never ran at all" --
        # both fell through to a crude subject/body heuristic that produced
        # exactly the generic boilerplate ("package has been delivered",
        # "some of the items") the prompt explicitly tells the LLM to avoid.
        if llm_fields.get("item_summary"):
            item_summary = llm_fields["item_summary"]
        elif llm_fields:
            # LLM ran successfully and explicitly said it couldn't find a
            # specific product name -- trust that over a heuristic guess.
            item_summary = UNNAMED_ITEM
        else:
            # LLM never ran (disabled) -- the heuristic fallback is the best
            # signal available.
            item_summary = self._extract_item_summary(subject, body)

        # Safety net regardless of which path produced it: never let known
        # generic boilerplate through as if it were a real product name
        # (shared with extractor.py's empty-card rejection check, so the
        # two can't silently disagree on what counts as "generic" again).
        if item_summary.strip().rstrip(".!").lower() in GENERIC_ITEM_SUMMARY_PHRASES:
            item_summary = UNNAMED_ITEM
        if item_summary == UNNAMED_ITEM:
            # Amazon names only categories: "Ordered: 5 items: Tops, Hosiery, and more"
            categories = re.match(r"\w+:? \d+ items?: (.{1,120})$", subject.strip())
            item_summary = categories.group(1) if categories else UNNAMED_ITEM

        # Dates - prefer explicit, then LLM, then rules
        order_date = self._parse_date(llm_fields.get("order_date"))
        delivery_date = self._validate_date_against_email(
            self._parse_date(llm_fields.get("delivery_date")), received_at
        )
        delivered = bool(
            delivery_date and received_at and delivery_date.date() <= received_at.date()
        )
        explicit_return_by = self._parse_date(llm_fields.get("explicit_return_by"))

        # Get return policy info from LLM
        return_window_days = llm_fields.get("return_window_days")
        return_policy_quote = llm_fields.get("return_policy_quote")

        # Compute return_by_date using priority logic
        return_by_date, return_confidence = self._compute_return_by_date(
            explicit_return_by=explicit_return_by,
            order_date=order_date,
            delivery_date=delivery_date,
            merchant_domain=merchant_domain,
            return_window_days=return_window_days,
            received_at=received_at,
        )

        # Build evidence snippet - only use actual return policy quote from LLM
        # CODE-008: Redact PII from evidence before storage
        raw_evidence = return_policy_quote
        evidence = redact_pii(raw_evidence, max_length=200) if raw_evidence else None

        # Build result
        result = ExtractedFields(
            merchant=merchant,
            merchant_domain=merchant_domain,
            item_summary=item_summary,
            order_date=order_date,
            delivery_date=delivery_date,
            delivered=delivered,
            explicit_return_by=explicit_return_by,
            return_window_days=return_window_days if (return_window_days or 0) > 0 else None,
            return_by_date=return_by_date,
            return_confidence=return_confidence,
            order_number=(
                rules_fields.get("order_number")
                or self._validate_order_number(
                    self._unmask_order_number(
                        llm_fields.get("order_number"), f"{original_subject}\n{original_body}"
                    )
                )
            ),
            amount=llm_fields.get("amount"),
            currency=llm_fields.get("currency", "USD"),
            return_portal_link=rules_fields.get("return_portal_link"),
            tracking_link=rules_fields.get("tracking_link"),
            evidence_snippet=evidence,
            extraction_method="hybrid" if llm_fields else "rules",
        )

        log_event(
            "returns.extractor.complete",
            has_return_by=return_by_date is not None,
            confidence=return_confidence.value,
            method=result.extraction_method,
        )

        return result

    def _extract_with_rules(self, body: str, subject: str) -> dict:
        """Extract fields using regex patterns."""
        text = f"{subject}\n{body}".lower()
        result = {}

        # Order number
        candidates = (
            self._validate_order_number(match.group(1).upper())
            for pattern in self.ORDER_NUMBER_PATTERNS
            for match in re.finditer(pattern, text, re.IGNORECASE | re.MULTILINE)
        )
        order_number = next(filter(None, candidates), None)
        if order_number:
            result["order_number"] = order_number

        # Tracking link
        for pattern in self.TRACKING_LINK_PATTERNS:
            match = re.search(pattern, body, re.IGNORECASE)
            if match:
                result["tracking_link"] = match.group(1)
                break

        # Return portal link
        for pattern in self.RETURN_PORTAL_PATTERNS:
            match = re.search(pattern, body, re.IGNORECASE)
            if match:
                result["return_portal_link"] = match.group(1)
                break

        return result

    def _extract_with_llm(
        self,
        from_address: str,
        subject: str,
        body: str,
        received_at: datetime | None = None,
    ) -> dict:
        """Extract fields using LLM."""
        body_truncated = body[:PIPELINE_BODY_TRUNCATION] if body else ""

        logger.info(
            "LLM extraction input: body_length=%d, truncated_length=%d",
            len(body) if body else 0,
            len(body_truncated),
        )

        # Privacy: Redact PII from body before sending to Gemini
        body_redacted = redact_pii(body_truncated, max_length=PIPELINE_BODY_TRUNCATION)

        # Use the email's received date as "today" so the LLM correctly interprets
        # relative dates like "Delivered today" or "Arriving tomorrow"
        context_date = received_at or datetime.now()
        prompt = load_prompt("extractor", "user_template").format(
            today=context_date.strftime("%Y-%m-%d"),
            subject=self._sanitize(subject, 200),
            from_address=self._sanitize(from_address, 100),
            body=self._sanitize(body_redacted, PIPELINE_BODY_TRUNCATION),
        )

        # Call LLM with retry, system instruction, and structured output
        response_text = self._call_llm_with_retry(
            prompt,
            system_instruction=load_prompt("extractor", "system_instruction"),
            response_schema=EXTRACTOR_RESPONSE_SCHEMA,
        )

        # Parse JSON response
        result = self._parse_llm_response(response_text)

        # LOG: What LLM returned (for validation)
        logger.info(
            "LLM extraction output: return_window_days=%s, has_quote=%s, has_return_by=%s",
            result.get("return_window_days"),
            bool(result.get("return_policy_quote")),
            bool(result.get("explicit_return_by")),
        )
        quote = result.get("return_policy_quote")
        if quote:
            logger.debug("LLM extracted quote: %s", quote[:200])

        return result

    def _parse_llm_response(self, response_text: str) -> dict:
        """Parse LLM JSON response."""
        try:
            # Handle markdown code blocks
            json_text = response_text.strip()
            if json_text.startswith("```"):
                # Should not trigger with response_schema
                counter("returns.extractor.code_fence_fallback")
                logger.warning("Extractor response contained code fences (unexpected with schema)")
                json_text = re.sub(r"^```(?:json)?\n?", "", json_text)
                json_text = re.sub(r"\n?```$", "", json_text)

            data = json.loads(json_text)

            # Validate with schema
            validated = LLMExtractionSchema.model_validate(data)
            return validated.model_dump()

        except Exception as e:
            # Not the original error: its message can quote the email.
            raise ValueError(f"unusable answer ({describe_error(e)})") from None

    @staticmethod
    def _validate_date_against_email(
        date: datetime | None, received_at: datetime | None
    ) -> datetime | None:
        """Reject LLM-extracted dates that are implausibly far from the email date."""
        if date is None or received_at is None:
            return date
        # Normalize both to naive for comparison (avoid tz-aware vs tz-naive error)
        d = date.replace(tzinfo=None) if date.tzinfo else date
        r = received_at.replace(tzinfo=None) if received_at.tzinfo else received_at
        delta_days = abs((d - r).days)
        if delta_days > PIPELINE_DATE_WINDOW_DAYS:
            logger.warning("Rejecting an extracted date %d days from the email's", delta_days)
            return None
        return date

    def _compute_return_by_date(
        self,
        explicit_return_by: datetime | None,
        order_date: datetime | None,
        delivery_date: datetime | None,
        merchant_domain: str,
        return_window_days: int | None = None,
        received_at: datetime | None = None,
    ) -> tuple[datetime | None, ReturnConfidence]:
        """
        Compute return_by_date using PRD priority logic.

        Priority:
        1. EXACT: Explicit return-by date found in email
        2. ESTIMATED (email): Return window days from email + anchor date
        3. ESTIMATED (merchant): Merchant rule window + anchor date
        4. UNKNOWN: No date info

        ``received_at`` is used as a last-resort anchor when both
        ``order_date`` and ``delivery_date`` are None.
        """
        # Normalize received_at to naive to avoid tz-aware vs tz-naive mismatches
        # (LLM-parsed dates are typically naive; received_at from Gmail is tz-aware)
        if received_at and received_at.tzinfo is not None:
            received_at = received_at.replace(tzinfo=None)

        # Validate LLM-extracted dates against email received date
        order_date = self._validate_date_against_email(order_date, received_at)
        delivery_date = self._validate_date_against_email(delivery_date, received_at)
        explicit_return_by = self._validate_date_against_email(explicit_return_by, received_at)

        # P1: Explicit return-by date from email
        if explicit_return_by:
            return explicit_return_by, ReturnConfidence.EXACT

        merchants = self.merchant_rules.get("merchants", {})
        rule = merchants.get(merchant_domain) or merchants.get("_default")

        # P2: Return window from email (with quote evidence)
        if return_window_days and return_window_days > 0:
            if rule and rule.get("anchor") == "order":
                anchor = order_date or received_at
            else:
                anchor = delivery_date or order_date or received_at
            if anchor:
                return_by = anchor + timedelta(days=return_window_days)
                return return_by, ReturnConfidence.ESTIMATED

        # P3: Use merchant rules as fallback
        if rule:
            days = rule.get("days", PIPELINE_DEFAULT_RETURN_DAYS)
            anchor_type = rule.get("anchor", "delivery")

            # Get anchor date, falling back to received_at
            anchor = delivery_date if anchor_type == "delivery" else order_date
            if anchor is None:
                anchor = order_date or received_at

            if anchor:
                return_by = anchor + timedelta(days=days)
                return return_by, ReturnConfidence.ESTIMATED

        # P4: Unknown
        return None, ReturnConfidence.UNKNOWN

    def _guess_merchant(self, from_address: str, subject: str) -> str:  # noqa: ARG002
        """Guess merchant name from email metadata."""
        # Extract from "Name <email>" format
        match = re.search(r"^([^<]+)", from_address)
        if match:
            name = match.group(1).strip()
            # Clean up common suffixes
            name = re.sub(
                r"\s*(Customer Service|Support|Orders?|Shipping).*$", "", name, flags=re.IGNORECASE
            )
            if name and len(name) > 2:
                return name

        # Extract from domain
        domain_match = re.search(r"@([^.]+)", from_address)
        if domain_match:
            return domain_match.group(1).title()

        return "Unknown Merchant"

    def _extract_item_summary(self, subject: str, body: str) -> str:
        """Extract item summary from subject/body when LLM unavailable."""
        # Try subject first
        # Remove common prefixes
        summary = re.sub(
            r"^(Your |Order |Shipping |Delivery |RE: |FW: )+",
            "",
            subject,
            flags=re.IGNORECASE,
        )

        if len(summary) > 10:
            return summary[:100]

        # Fallback to first line of body
        if body:
            first_line = body.split("\n")[0][:100]
            return first_line or "Purchase"

        return "Purchase"

    def _parse_date(self, date_str: str | None) -> datetime | None:
        """Parse date string to datetime."""
        if not date_str:
            return None

        try:
            # Try ISO format first
            return datetime.fromisoformat(date_str)
        except ValueError:
            pass

        # Try common formats
        for fmt in ["%Y-%m-%d", "%m/%d/%Y", "%d/%m/%Y", "%B %d, %Y"]:
            try:
                return datetime.strptime(date_str, fmt)
            except ValueError:
                continue

        return None

    def _sanitize(self, text: str, max_length: int) -> str:
        """Sanitize input for LLM prompt.

        CODE-007: Delegates to shared sanitize_llm_input().
        """
        from reclaim.utils.redaction import sanitize_llm_input

        return sanitize_llm_input(text, max_length=max_length, counter_prefix="extractor")
