"""
Input validation utilities.

SEC-012: Validates user input to prevent injection attacks and ensure data integrity.
"""

from __future__ import annotations

import re


class ValidationError(ValueError):
    """Raised when input validation fails."""

    pass


def validate_email_id(email_id: str | None) -> str | None:
    """
    Validate a Gmail message ID.

    Args:
        email_id: The email ID to validate

    Returns:
        The validated email ID or None if input was None

    Raises:
        ValidationError: If email ID is invalid
    """
    if email_id is None:
        return None

    email_id = email_id.strip()

    if not email_id:
        return None

    # Gmail message IDs are typically 16 hex characters
    # But we'll be lenient and allow alphanumeric up to reasonable length
    if len(email_id) > 100:
        raise ValidationError("Email ID exceeds maximum length")

    if not re.match(r"^[A-Za-z0-9_-]+$", email_id):
        raise ValidationError("Invalid email ID format")

    return email_id
