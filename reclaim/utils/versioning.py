"""
Model and Prompt Version Tracking

Central source of truth for model/prompt versions used in classification.
These versions MUST be logged with every classification to ensure:
- Reproducible baseline measurements
- Accurate A/B testing and shadow deployments
- Clear audit trail for debugging regressions

IMPORTANT: Changing these constants requires:
1. Update constants below
2. Add new row to VERSIONS.md at repo root
3. Run shadow period + golden set replay before deploying
4. Update baseline.md with new version results

See CONTRIBUTING.md for full version change workflow.
"""

from __future__ import annotations

import hashlib

# Model Configuration
# These should match the actual Gemini model being used in production
MODEL_NAME = "gemini-2.0-flash"
MODEL_VERSION = "2.0"


def compute_prompt_version(*templates: str) -> str:
    """
    Compute a short, content-derived version string for a set of prompt
    templates (e.g. a system instruction + a user template).

    Replaces a manually-maintained version string — which can silently
    drift from the prompt text it's supposed to describe — with a hash
    of what was actually loaded, so prompt_version always reflects what
    was actually sent to the model.

    Uses a NUL separator between templates (rather than plain
    concatenation) so "ab"+"c" and "a"+"bc" don't collide.

    Args:
        *templates: One or more prompt template strings, in a stable order.

    Returns:
        First 8 hex characters of the SHA-256 hash of the templates.
    """
    combined = "\x00".join(templates)
    return hashlib.sha256(combined.encode("utf-8")).hexdigest()[:8]


def get_version_metadata(*prompt_templates: str) -> dict[str, str]:
    """
    Get version metadata dict for logging.

    Args:
        *prompt_templates: The prompt template(s) actually used for this
            classification/extraction (e.g. system instruction + user
            template), in a stable order. Required to compute
            prompt_version — there is no meaningful default.

    Returns:
        Dict with model_name, model_version, prompt_version fields
        matching ClassificationContract schema.
    """
    return {
        "model_name": MODEL_NAME,
        "model_version": MODEL_VERSION,
        "prompt_version": compute_prompt_version(*prompt_templates),
    }


def format_version_string(*prompt_templates: str) -> str:
    """
    Format version as human-readable string.

    Args:
        *prompt_templates: Same as get_version_metadata().

    Returns:
        Version string like "gemini-2.0-flash/2.0/prompt-a1b2c3d4"
    """
    prompt_version = compute_prompt_version(*prompt_templates)
    return f"{MODEL_NAME}/{MODEL_VERSION}/prompt-{prompt_version}"
