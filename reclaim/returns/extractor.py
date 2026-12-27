"""
Returnable Receipt Extractor - Main orchestrator for the 3-stage pipeline.

Coordinates:
1. MerchantDomainFilter (Stage 1) - Fast rule-based pre-filter
2. ReturnabilityClassifier (Stage 2) - LLM-based returnability check
3. ReturnFieldExtractor (Stage 3) - Hybrid LLM + rules field extraction

Entry point: ReturnableReceiptExtractor.extract_from_email()
"""

from __future__ import annotations

import re
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import yaml

from reclaim.config import (
    GENERIC_ITEM_SUMMARY_PHRASES,
    LLM_MAX_WORKERS,
    PIPELINE_MIN_BODY_CHARS,
)
from reclaim.infrastructure.llm_budget import check_budget, record_llm_call
from reclaim.observability.logging import describe_error, get_logger
from reclaim.observability.telemetry import counter, log_event
from reclaim.returns.field_extractor import UNNAMED_ITEM, ReturnFieldExtractor
from reclaim.returns.filters import MerchantDomainFilter
from reclaim.returns.models import ReturnCard, ReturnConfidence
from reclaim.returns.returnability_classifier import (
    ReturnabilityClassifier,
)
from reclaim.returns.types import (
    ExtractedFields,
    ExtractionResult,
    ExtractionStage,
    RetryReason,
)
from reclaim.utils.email_text import hide_customer, may_point_to_html, readable_text
from reclaim.utils.html import html_to_text
from reclaim.utils.redaction import redact

logger = get_logger(__name__)

# Minimum useful characters in body_text before preferring HTML conversion.
# Some merchants (e.g., Best Buy) send body_text that is just "View as a Web page"
# links with no actual content — all real content is in the HTML.
_MIN_USEFUL_BODY_CHARS = PIPELINE_MIN_BODY_CHARS


def _is_body_boilerplate(body: str) -> bool:
    """Check if body text is empty or just boilerplate (URLs, separators)."""
    if not body:
        return True
    stripped = re.sub(r"https?://\S+", "", body)
    stripped = re.sub(r"[=\-]{3,}", "", stripped)
    stripped = re.sub(r"\s+", " ", stripped).strip()
    return len(stripped) < _MIN_USEFUL_BODY_CHARS


# Common words to ignore when comparing item summaries for overlap
_STOP_WORDS = frozenset(
    {
        "the",
        "a",
        "an",
        "and",
        "or",
        "for",
        "of",
        "in",
        "to",
        "with",
        "by",
        "on",
        "at",
        "from",
        "is",
        "it",
        "its",
        "your",
        "my",
        "this",
        "that",
        "x",
        "oz",
        "ct",
        "pk",
        "pack",
        "count",
        "size",
        "color",
        "qty",
    }
)

# Minimum word length to consider meaningful
_MIN_WORD_LEN = 3


_ORDER_KEYWORDS = {
    "order confirmation",
    "your order",
    "order placed",
    "receipt",
    "purchase confirmation",
    "thank you for your",
}
_SHIPPING_KEYWORDS = {
    "shipped",
    "delivered",
    "delivery",
    "tracking",
    "on its way",
    "out for delivery",
}


def _email_link_priority(subject: str) -> int:
    """Lower = better priority for the 'View Order Email' link."""
    lower = subject.lower()
    if any(kw in lower for kw in _ORDER_KEYWORDS):
        return 0  # order confirmation — best
    if any(kw in lower for kw in _SHIPPING_KEYWORDS):
        return 2  # shipping/delivery — fallback
    return 1  # unknown — might be order-related, rank above shipping


def _items_overlap(summary_a: str | None, summary_b: str | None) -> bool:
    """Check if two item summaries share meaningful product-name words.

    Tokenizes both summaries, strips stop words and short tokens, and checks
    whether they share at least one significant word. Returns True if either
    summary is empty/None (conservative: don't block merge when we can't tell).
    """
    if not summary_a or not summary_b:
        return True  # can't tell — allow merge

    tokens_a = {
        w
        for w in re.split(r"[\s,;/|&()\-]+", summary_a.lower())
        if len(w) >= _MIN_WORD_LEN and w not in _STOP_WORDS
    }
    tokens_b = {
        w
        for w in re.split(r"[\s,;/|&()\-]+", summary_b.lower())
        if len(w) >= _MIN_WORD_LEN and w not in _STOP_WORDS
    }

    if not tokens_a or not tokens_b:
        return True  # can't tell — allow merge

    return bool(tokens_a & tokens_b)


class ReturnableReceiptExtractor:
    """
    Main orchestrator for returnable purchase extraction.

    Pipeline:
    1. MerchantDomainFilter → Quick domain-based pre-filter (free)
    2. ReturnabilityClassifier → LLM decides if returnable (~$0.0001)
    3. ReturnFieldExtractor → Hybrid LLM + rules extraction (~$0.0002)

    Total cost per email: ~$0.00005 (accounting for filter rejection rate)
    """

    def __init__(self, merchant_rules_path: Path | None = None):
        """
        Initialize extractor with merchant rules.

        Args:
            merchant_rules_path: Path to merchant_rules.yaml
        """
        if merchant_rules_path is None:
            merchant_rules_path = (
                Path(__file__).parent.parent.parent / "config" / "merchant_rules.yaml"
            )

        self.merchant_rules = self._load_merchant_rules(merchant_rules_path)

        # Initialize pipeline stages
        self.domain_filter = MerchantDomainFilter(merchant_rules=self.merchant_rules)
        self.returnability_classifier = ReturnabilityClassifier()
        self.field_extractor = ReturnFieldExtractor(self.merchant_rules)

        logger.info(
            "ReturnableReceiptExtractor initialized with %d merchant rules",
            len(self.merchant_rules.get("merchants", {})),
        )

    def _load_merchant_rules(self, path: Path) -> dict:
        """Load merchant rules from YAML."""
        if not path.exists():
            logger.warning("Merchant rules not found at %s", path)
            return {"merchants": {}}

        with open(path) as f:
            return yaml.safe_load(f)

    def extract_from_email(
        self,
        user_id: str,
        email_id: str,
        from_address: str,
        subject: str,
        body: str,
        received_at: datetime | None = None,
        body_html: str | None = None,
        customer_name: str | None = None,
    ) -> ExtractionResult:
        """
        Extract return card from email if it's a returnable purchase.

        This is the main entry point for the extraction pipeline.

        Args:
            user_id: User who owns this email
            email_id: Gmail message ID
            from_address: Email sender
            subject: Email subject
            body: Email body text
            received_at: When email was received
            body_html: Raw HTML body (used as fallback when body is empty)
            customer_name: The user's name, to keep it from the AI

        Returns:
            ExtractionResult with success=True and card if returnable,
            success=False with rejection_reason otherwise.

        Side Effects:
            - Calls Gemini API (2 calls for returnable emails)
            - Logs extraction events
            - Increments telemetry counters
        """
        # Convert HTML body to text when plain-text body is empty or boilerplate
        readable = readable_text(body)
        if body_html and _is_body_boilerplate(readable):
            body = html_to_text(body_html)
            readable = readable_text(body)
            logger.info("Converted HTML body to text (%d chars)", len(body))
        elif body_html and may_point_to_html(readable):
            # Added, not replaced: "view in your browser" is also in emails whose text
            # is complete, and whose HTML may be nothing but pictures.
            body = f"{body}\n\n{html_to_text(body_html)}"
            readable = readable_text(body)
            logger.info("Added HTML body to text (%d chars)", len(body))

        # What the AI gets to see. The rules below look at the original, for the
        # links and because the filter's word list was made for it.
        ai_subject = hide_customer(subject, customer_name)
        ai_body = hide_customer(readable, customer_name)

        counter("returns.extraction.started")
        logger.debug("EXTRACTION START: subject='%s' from='%s'", subject, from_address)

        # =========================================================
        # Stage 1: Domain Filter (FREE)
        # =========================================================
        filter_result = self.domain_filter.filter(
            from_address=from_address,
            subject=subject,
            snippet=body[:2000] if body else "",
        )

        if not filter_result.is_candidate:
            counter("returns.extraction.rejected_filter")
            logger.debug("STAGE 1 REJECTED: domain=%s", filter_result.domain)
            # After the colon comes what the rule matched, such as "doordash order".
            rule = filter_result.reason.split(":")[0]
            log_event("returns.extraction.rejected", stage="filter", reason=rule)
            return ExtractionResult.rejected_at_filter(filter_result)

        counter("returns.extraction.passed_filter")
        logger.debug("STAGE 1 PASSED: domain=%s", filter_result.domain)
        logger.info("STAGE 1 PASSED -> proceeding to LLM classifier")

        # =========================================================
        # SCALE-001: Budget Check before LLM calls
        # =========================================================
        budget_status = check_budget(user_id)
        if not budget_status.is_allowed:
            counter("returns.extraction.rejected_budget")
            logger.warning(
                "BUDGET EXCEEDED: user=%s reason=%s", redact(user_id), budget_status.reason
            )
            log_event(
                "returns.extraction.rejected",
                stage="budget",
                reason=budget_status.reason,
                user_calls=budget_status.user_calls_today,
                global_calls=budget_status.global_calls_today,
            )
            return ExtractionResult.rejected_budget_exceeded(
                filter_result, budget_status.reason or ""
            )

        # =========================================================
        # Stage 2: Returnability Classifier (~$0.0001)
        # =========================================================
        returnability = self.returnability_classifier.classify(
            from_address=from_address,
            subject=ai_subject,
            snippet=ai_body[:2000],
        )

        # SCALE-001: Record classifier LLM call
        record_llm_call(user_id, "classifier")

        if not returnability.is_returnable:
            counter("returns.extraction.rejected_classifier")
            log_event(
                "returns.extraction.rejected",
                stage="classifier",
                receipt_type=returnability.receipt_type.value,
            )
            return ExtractionResult.rejected_at_classifier(filter_result, returnability)

        counter("returns.extraction.passed_classifier")
        logger.info(
            "STAGE 2 PASSED BY LLM: type=%s -> proceeding to extraction",
            returnability.receipt_type.value,
        )

        # =========================================================
        # Stage 3: Field Extraction (~$0.0002)
        # =========================================================
        # SCALE-001: Record extractor LLM call. Before the call, because one
        # that fails costs money too.
        record_llm_call(user_id, "extractor")
        fields = self.field_extractor.extract(
            from_address=from_address,
            subject=ai_subject,
            body=ai_body,
            merchant_domain=filter_result.domain,
            received_at=received_at,
            original=(subject, body),
        )

        counter("returns.extraction.passed_extractor")

        # =========================================================
        # Build ReturnCard
        # =========================================================
        card = self._build_return_card(
            user_id=user_id,
            email_id=email_id,
            fields=fields,
            received_at=received_at,
        )

        # Reject cards with no identifiable content (no item and no order number,
        # or item_summary is just a generic email phrase echoing the subject line)
        item_text = (card.item_summary or "").strip().rstrip(".!").lower()
        if not card.order_number and (
            not card.item_summary or item_text in GENERIC_ITEM_SUMMARY_PHRASES
        ):
            counter("returns.extraction.rejected_empty_card")
            logger.info("EMPTY CARD REJECTED: no item_summary or order_number")
            return ExtractionResult(
                success=False,
                filter_result=filter_result,
                returnability_result=returnability,
                extracted_fields=fields,
                rejection_reason="empty_card:no_item_or_order",
                stage_reached=ExtractionStage.EXTRACTOR,
            )

        counter("returns.extraction.completed")
        log_event(
            "returns.extraction.completed",
            confidence=fields.return_confidence.value,
            has_return_by=fields.return_by_date is not None,
        )

        return ExtractionResult.completed(
            card=card,
            filter_result=filter_result,
            returnability=returnability,
            fields=fields,
        )

    def _build_return_card(
        self,
        user_id: str,
        email_id: str,
        fields: ExtractedFields,
        received_at: datetime | None,  # noqa: ARG002
    ) -> ReturnCard:
        """Build ReturnCard from extracted fields."""
        now = datetime.now(UTC)

        return ReturnCard(
            id=str(uuid.uuid4()),
            user_id=user_id,
            merchant=fields.merchant,
            merchant_domain=fields.merchant_domain,
            item_summary=fields.item_summary,
            confidence=fields.return_confidence,
            source_email_ids=[email_id],
            order_number=fields.order_number,
            amount=fields.amount,
            currency=fields.currency,
            order_date=fields.order_date,
            delivery_date=fields.delivery_date,
            delivered=fields.delivered,
            return_window_days=fields.return_window_days,
            return_by_date=fields.return_by_date,
            return_portal_link=fields.return_portal_link,
            shipping_tracking_link=fields.tracking_link,
            evidence_snippet=fields.evidence_snippet,
            created_at=now,
            updated_at=now,
        )

    def _process_one_email(
        self,
        user_id: str,
        email: dict[str, Any],
        customer_name: str | None = None,
    ) -> ExtractionResult:
        """
        Process a single email, converting any exception into a failed
        ExtractionResult rather than propagating it. Extracted from the
        former inline loop body in process_email_batch() so it can be
        submitted to a thread pool, one call per email.

        Stamps the email's ID on every outcome: later batch steps reorder and
        merge results, so position alone can't tell the client which email a
        result belongs to.
        """
        try:
            result = self.extract_from_email(
                user_id=user_id,
                email_id=email["id"],
                from_address=email.get("from", ""),
                subject=email.get("subject", ""),
                body=email.get("body", ""),
                received_at=email.get("received_at"),
                body_html=email.get("body_html"),
                customer_name=customer_name,
            )
        except Exception as e:
            logger.error("Failed to process an email: %s", describe_error(e))
            logger.debug("Details", exc_info=True)
            counter("returns.extraction.error")
            result = ExtractionResult(
                success=False,
                rejection_reason=f"error:{str(e)[:100]}",
                stage_reached=ExtractionStage.ERROR,
                retry_reason=RetryReason.ERROR,
            )
        result.email_id = email["id"]
        return result

    def process_email_batch(
        self,
        user_id: str,
        emails: list[dict[str, Any]],
        customer_name: str | None = None,
    ) -> list[ExtractionResult]:
        """
        Process a batch of emails and deduplicate results.

        Runs each email's classify-then-extract pipeline concurrently,
        bounded by LLM_MAX_WORKERS — the classifier/extractor sequence stays
        sequential *within* one email (extractor only runs if the classifier
        says returnable), but multiple emails' pipelines run in parallel
        across worker threads.

        Args:
            user_id: User who owns these emails
            emails: List of email dicts with keys:
                    - id: Gmail message ID
                    - from: Sender address
                    - subject: Subject line
                    - body: Body text
                    - body_html: Optional HTML body (fallback when body is empty)
                    - received_at: Optional datetime
            customer_name: The user's name, to keep it from the AI

        Returns:
            List of ExtractionResult for each email (deduplicated), in the
            same order as the input `emails` list regardless of which
            worker finishes first.
        """
        with ThreadPoolExecutor(max_workers=LLM_MAX_WORKERS) as executor:
            results = list(
                executor.map(
                    lambda email: self._process_one_email(user_id, email, customer_name),
                    emails,
                )
            )

        # Deduplicate successful results
        results = self._deduplicate_results(results)

        # Sort source_email_ids: order confirmation first, then unknown, then shipping
        subject_by_id = {e["id"]: e.get("subject", "") for e in emails}
        for result in results:
            if result.card and len(result.card.source_email_ids) > 1:
                result.card.source_email_ids.sort(
                    key=lambda eid: _email_link_priority(subject_by_id.get(eid, ""))
                )

        # Log batch summary
        successful = sum(1 for r in results if r.success)
        log_event(
            "returns.extraction.batch_complete",
            total=len(emails),
            successful=successful,
            user=redact(user_id),
        )

        return results

    @staticmethod
    def _card_richness(card: ReturnCard) -> int:
        """Score how many useful fields a card has (higher = richer)."""
        score = 0
        if card.order_number:
            score += 2
        if card.return_by_date:
            score += 3
        if card.amount:
            score += 1
        if card.order_date:
            score += 1
        if card.delivery_date:
            score += 1
        if card.item_summary and len(card.item_summary) > 10:
            score += 1
        if card.evidence_snippet:
            score += 1
        return score

    def _fill_from_siblings(self, card: ReturnCard, siblings: list[ReturnCard]) -> None:
        """Complete a card with what the other emails about the same order say.

        Each email knows only a part: the confirmation has the policy, and an
        estimate of the delivery date that the delivery email replaces. Where
        two emails disagree, the earlier deadline counts: too early beats too
        late, and the result doesn't depend on which email comes first.
        """
        cards = [card, *siblings]

        if card.item_summary == UNNAMED_ITEM:
            card.item_summary = next(
                (c.item_summary for c in siblings if c.item_summary != UNNAMED_ITEM), UNNAMED_ITEM
            )
        card.order_date = min((c.order_date for c in cards if c.order_date), default=None)
        card.return_window_days = min(
            (c.return_window_days for c in cards if c.return_window_days), default=None
        )
        arrivals = [c.delivery_date for c in cards if c.delivered and c.delivery_date]
        estimates = [c.delivery_date for c in cards if c.delivery_date]
        card.delivered = bool(arrivals)
        card.delivery_date = min(arrivals or estimates, default=None)

        exact = [c for c in cards if c.confidence == ReturnConfidence.EXACT and c.return_by_date]
        if exact:
            card.return_by_date = min(c.return_by_date for c in exact if c.return_by_date)
            card.confidence = ReturnConfidence.EXACT
            return

        card_deadline, confidence = self.field_extractor._compute_return_by_date(
            explicit_return_by=None,
            order_date=card.order_date,
            delivery_date=card.delivery_date,
            merchant_domain=(card.merchant_domain or "").lower(),
            return_window_days=card.return_window_days,
        )
        if card_deadline is None:
            # No date to count from. Each email was counted from the day it was sent.
            card_deadline = min((c.return_by_date for c in cards if c.return_by_date), default=None)
            confidence = ReturnConfidence.ESTIMATED if card_deadline else card.confidence
        card.return_by_date, card.confidence = card_deadline, confidence

    def _deduplicate_results(self, results: list[ExtractionResult]) -> list[ExtractionResult]:
        """Deduplicate extraction results in three passes.

        Pass 1: Group by (merchant_domain, order_number) — same merchant, same order.
        Pass 2: Merge cross-domain groups that share the same order_number —
                handles cases like ILIA emails from shopifyemail.com vs iliabeauty.com.
        Pass 3: Merge cards without order numbers into their merchant's group
                when there's exactly one group for that merchant (unambiguous).

        For each group, keeps the richest card and completes it from the others
        (see _fill_from_siblings).
        """
        successful = [r for r in results if r.success and r.card]
        non_successful = [r for r in results if not r.success or not r.card]

        if not successful:
            return results

        # Pass 1: Group by (merchant_domain, order_number)
        groups: dict[tuple[str, str], list[ExtractionResult]] = {}
        ungrouped: list[ExtractionResult] = []

        for r in successful:
            card = r.card
            assert card is not None  # guaranteed by filter above
            key_domain = (card.merchant_domain or "").lower()
            key_order = (card.order_number or "").strip()

            if not key_order:
                ungrouped.append(r)
                continue

            key = (key_domain, key_order)
            groups.setdefault(key, []).append(r)

        # Pass 2: Merge cross-domain groups sharing the same order_number
        by_order: dict[str, list[tuple[str, str]]] = {}
        for key_domain, key_order in groups:
            by_order.setdefault(key_order, []).append((key_domain, key_order))

        for keys in by_order.values():
            if len(keys) <= 1:
                continue
            # Merge all groups for this order_number into the first group
            primary_key = keys[0]
            for secondary_key in keys[1:]:
                groups[primary_key].extend(groups.pop(secondary_key))
            logger.info("Dedup: merged %d domain variants of one order", len(keys))

        # Pass 3: Merge ungrouped (no order#) into unambiguous merchant groups
        # Build domain -> group keys mapping
        domain_to_keys: dict[str, list[tuple[str, str]]] = {}
        for key in groups:
            domain_to_keys.setdefault(key[0], []).append(key)

        # Collect merge candidates per group key first, then only merge
        # when exactly one ungrouped card targets a group. This prevents
        # cards from different orders (same merchant, missing order#)
        # from being incorrectly merged into one group.
        merge_candidates: dict[tuple[str, str], list[ExtractionResult]] = {}
        still_ungrouped: list[ExtractionResult] = []
        for r in ungrouped:
            assert r.card is not None  # guaranteed by filter above
            card_domain = (r.card.merchant_domain or "").lower()
            matching_keys = domain_to_keys.get(card_domain, [])
            if len(matching_keys) == 1:
                # Only merge if items share meaningful words with any card
                # in the group — prevents cards from unrelated orders being
                # merged just because the merchant has one order with an order#.
                group_items = groups[matching_keys[0]]
                if any(
                    _items_overlap(r.card.item_summary, gr.card.item_summary)
                    for gr in group_items
                    if gr.card is not None
                ):
                    merge_candidates.setdefault(matching_keys[0], []).append(r)
                else:
                    still_ungrouped.append(r)
            else:
                still_ungrouped.append(r)

        for target_key, candidates in merge_candidates.items():
            if len(candidates) == 1:
                # Unambiguous: exactly one no-order# card for this merchant group
                groups[target_key].append(candidates[0])
                logger.info("Dedup: merged a no-order# card into an order")
            else:
                # Multiple no-order# cards for the same merchant.
                # If all candidates share the same product (items overlap pairwise),
                # they're likely the same order (e.g. shipped + out-for-delivery +
                # delivered emails). Merge them into the group.
                all_same_product = all(
                    _items_overlap(
                        candidates[0].card.item_summary,  # type: ignore[union-attr]
                        c.card.item_summary,  # type: ignore[union-attr]
                    )
                    for c in candidates[1:]
                )
                if all_same_product:
                    groups[target_key].extend(candidates)
                    logger.info(
                        "Dedup: merged %d same-product no-order# cards into an order",
                        len(candidates),
                    )
                else:
                    # Truly ambiguous: different products, keep separate
                    logger.info(
                        "Dedup: skipped merging %d ambiguous no-order# cards", len(candidates)
                    )
                    still_ungrouped.extend(candidates)

        # Merge each group into a single result
        deduped: list[ExtractionResult] = []

        for group in groups.values():
            if len(group) == 1:
                deduped.append(group[0])
                continue

            # Pick the richest card (r.card is guaranteed non-None by filter above)
            group.sort(
                key=lambda r: self._card_richness(r.card),  # type: ignore[arg-type]
                reverse=True,
            )
            winner = group[0]
            card = winner.card
            assert card is not None  # guaranteed by filter above

            # Merge source_email_ids from all siblings
            all_email_ids: list[str] = []
            seen: set[str] = set()
            for r in group:
                assert r.card is not None  # guaranteed by filter above
                for eid in r.card.source_email_ids:
                    if eid not in seen:
                        all_email_ids.append(eid)
                        seen.add(eid)
            card.source_email_ids = all_email_ids

            self._fill_from_siblings(card, [r.card for r in group[1:] if r.card])

            logger.info("Dedup: merged %d cards of one order", len(group))
            deduped.append(winner)

        return non_successful + deduped + still_ungrouped


# Convenience function for single email extraction
def extract_return_card(
    user_id: str,
    email_id: str,
    from_address: str,
    subject: str,
    body: str,
) -> ReturnCard | None:
    """
    Extract return card from a single email.

    Convenience wrapper that creates extractor and returns just the card.

    Returns:
        ReturnCard if email is returnable purchase, None otherwise.
    """
    extractor = ReturnableReceiptExtractor()
    result = extractor.extract_from_email(
        user_id=user_id,
        email_id=email_id,
        from_address=from_address,
        subject=subject,
        body=body,
    )
    return result.card if result.success else None
