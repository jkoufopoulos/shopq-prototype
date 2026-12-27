"""Logging setup.

Rule: a log line may say what the server did, never what an email said. Logs are
kept for weeks and readable by anyone with access to the cloud project, and
docs/privacy.html promises users they hold no email content. Details that help
while developing go to DEBUG, which production does not write.
"""

from __future__ import annotations

import logging
import os
import traceback
from pathlib import Path
from typing import Final

_HANDLER_ATTACHED: bool = False
_FORMAT: Final[str] = "%(asctime)s - %(name)s - %(levelname)s - %(message)s"


def _resolve_level() -> int:
    level_name = os.getenv("RECLAIM_LOG_LEVEL", os.getenv("SHOPQ_LOG_LEVEL", "INFO")).upper()
    return getattr(logging, level_name, logging.INFO)


def get_logger(name: str) -> logging.Logger:
    """Return a module logger configured with a single stream handler."""
    global _HANDLER_ATTACHED

    level = _resolve_level()

    if not _HANDLER_ATTACHED:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter(_FORMAT, datefmt="%Y-%m-%d %H:%M:%S"))
        root = logging.getLogger()
        root.addHandler(handler)
        root.setLevel(level)
        # httpx logs every request URL at INFO, and Google's token check takes
        # the user's access token as a URL parameter.
        logging.getLogger("httpx").setLevel(logging.WARNING)
        _HANDLER_ATTACHED = True
    else:
        logging.getLogger().setLevel(level)

    logger = logging.getLogger(name)
    logger.setLevel(level)
    return logger


def describe_error(error: BaseException) -> str:
    """Type and place of an error, without its message, which can quote email text."""
    frames = traceback.extract_tb(error.__traceback__)
    place = f" at {Path(frames[-1].filename).name}:{frames[-1].lineno}" if frames else ""
    return f"{type(error).__name__}{place}"
