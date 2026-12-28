# Reclaim - Claude Code Guidelines

## Project Overview

**Reclaim** is a Gmail companion that automatically detects online purchases from order/delivery emails and tracks return deadlines. It helps users never miss return windows through a three-stage AI extraction pipeline.

**Architecture**: Python FastAPI backend (stateless) + Chrome Manifest V3 extension
**AI Model**: Google Gemini (via Vertex AI)
**Database**: None server-side — fully stateless backend. `ReturnCard` data and Gmail OAuth are both handled/persisted client-side by the extension (see `BACKLOG.md`, stateless migration `7ce3c6d`)
**Deployment**: Google Cloud Run

## North Star

Help users track and act on return windows before they expire. Every feature should make it easier to:
1. Detect purchases from Gmail
2. Calculate accurate return deadlines
3. Surface expiring returns at the right time

## Critical Rules

### Single Database Principle
The backend is fully stateless, including for OAuth: `ReturnCard`s are computed per-request by the extraction pipeline and returned to the extension, which persists them client-side (see `extension/modules/sync/scanner.js` and `store.js`), and Gmail OAuth is handled client-side by the extension (`extension/modules/gmail/auth.js`) via `chrome.identity`. There is no server-side database at all: `reclaim/infrastructure/database.py` referenced in older docs no longer exists (removed in the stateless migration, `7ce3c6d`). The orphaned pre-stateless subsystem that still referenced a dead `BaseRepository`/SQLite pattern (`reclaim/gmail/` package, `reclaim/storage/user_credentials_repository.py` + `cloud.py`/`models.py`/`checkpoint.py`, `reclaim/infrastructure/{retry,circuitbreaker,idempotency,auth}.py`, `reclaim/runtime/`, `reclaim/api/middleware/auth.py`) has been deleted (2026-12-20 dead-code audit, `DEAD_CODE_AUDIT.md`) — none of it was reachable from `reclaim/api/app.py` (only `health_router` and `extract_router` are mounted).

### Three-Stage Extraction Pipeline
Email processing follows a fixed cost-optimization pattern:
1. **Filter (Stage 1)**: Domain blocklist/allowlist - FREE, rejects ~70% of emails
2. **Classifier (Stage 2)**: LLM returnability check - ~$0.0001 per email
3. **Extractor (Stage 3)**: Field extraction + date calculation - ~$0.0002 per email

Never bypass stages. See `reclaim/returns/extractor.py` for orchestration.

### Which order an email is about
The server only joins emails with the same order number, within one batch. Everything else is up to
the extension, which knows all orders: `resolveMatchingOrder()` in
`extension/modules/storage/resolution.js` is the only place with rules for this. A wrong match hides
an order, a missed one only shows it twice, so when in doubt it doesn't match.

### Module Import Convention
Always use explicit `reclaim.*` imports for Docker compatibility:
```python
# Correct
from reclaim.returns.models import ReturnCard
from reclaim.returns.extractor import ExtractionPipeline

# Wrong
from returns.models import ReturnCard
```

## Key Directories

```
reclaim/                    # Python backend
├── api/                    # FastAPI routes and middleware
├── returns/                # Core return tracking domain
│   ├── models.py           # ReturnCard, ReturnStatus, ReturnConfidence
│   ├── extractor.py        # 3-stage pipeline orchestrator
│   ├── filters.py          # Stage 1: Domain filtering
│   ├── returnability_classifier.py  # Stage 2: LLM check
│   └── field_extractor.py  # Stage 3: Field extraction
├── infrastructure/         # LLM budget, env/settings — cross-cutting concerns
├── storage/                 # cache.py only — no server-side persistence (stateless backend)
├── llm/                    # LLM client abstraction
└── utils/                  # Email parsing, PII redaction

extension/                  # Chrome Extension
├── background.js           # Service worker for email scanning
├── popup.js                # Extension popup UI
├── returns-sidebar-inner.js # Gmail sidebar
├── modules/                # Shared JS modules
│   ├── returns/api.js      # Backend API client
│   └── gmail/              # Gmail API + OAuth
└── dist/                   # Built artifacts (webpack)

config/
└── merchant_rules.yaml     # Return policies by merchant domain
```

## Data Models

### ReturnCard
Core domain model with these key fields:
- `status`: ACTIVE | EXPIRING_SOON | EXPIRED | RETURNED | DISMISSED
- `confidence`: EXACT (explicit date) | ESTIMATED (calculated) | UNKNOWN
- `return_by_date`: Calculated deadline
- `merchant_name`, `item_description`, `purchase_date`, `order_id`

Use `to_db_dict()` and `from_db_row()` for persistence.

### Merchant Rules (YAML)
Return policies live in `config/merchant_rules.yaml`:
```yaml
amazon.com:
  return_window_days: 30
  anchor: delivery  # or "order"
```
Default: 30 days from delivery for unknown merchants.

## Development Commands

### Backend
```bash
# Install dependencies
uv sync

# Run API server (development)
uv run uvicorn reclaim.api.app:app --reload

# Run tests
PYTHONPATH=. RECLAIM_USE_LLM=false uv run pytest reclaim/tests/ -v

# Code quality
make fmt        # Auto-format with ruff
make lint       # Check formatting + linting
make typecheck  # Run mypy
make ci         # Full CI pipeline
```

### Extension
```bash
cd extension
npm install
npm run build   # Production build
npm run watch   # Development with hot reload
npm test        # Run tests
```

Load in Chrome: `chrome://extensions` → Developer mode → Load unpacked → select `extension/`

## Environment Variables

Required in `.env`:
```bash
GOOGLE_API_KEY              # Gemini API key
GOOGLE_CLOUD_PROJECT        # GCP project ID
RECLAIM_ENV                 # development | production
RECLAIM_USE_LLM             # true | false (disable for tests)
```

## Code Style

- **Python**: Ruff formatter, line length 100, Google-style docstrings
- **JavaScript**: ESLint, Webpack bundling
- **Commits**: Semantic prefixes (`feat:`, `fix:`, `test:`)

## API Design Patterns

- FastAPI + Pydantic for strong typing
- Rate limiting: 60 req/min, 1000 req/hour per user
- CORS restricted to known origins (localhost allowed in dev)
- Use `@retry_on_db_lock()` decorator for SQLite operations

## Testing

```bash
# Full backend suite (mock LLM)
PYTHONPATH=. RECLAIM_USE_LLM=false pytest reclaim/tests/ -v

# Specific test file
PYTHONPATH=. RECLAIM_USE_LLM=false pytest reclaim/tests/test_extraction_pipeline.py -v
```

Note: the repo-root `tests/` directory holds eval scripts (`tests/eval/`), not pytest tests.

`tests/eval/realistic_emails.py` has made-up emails that are as messy as real ones, and
`tests/eval/clothes_emails.py` two months of someone who buys a lot of clothes, many of them nearly
the same. The server and extension tests replay the AI's saved answers to them. If a prompt, the
model or the email clean-up changes, those tests fail until the answers are recorded again with the
live AI (only new questions are asked; `--all` asks everything again):

```bash
PYTHONPATH=. python tests/eval/record_realistic.py   # then read the diff
```

Never put a real email in the repository, not even a shortened one. Copy its structure instead.

## Common Tasks

### Adding a New Merchant
Edit `config/merchant_rules.yaml`:
```yaml
newstore.com:
  return_window_days: 14
  anchor: order
```

### Debugging Extraction
Enable verbose logging or check the extraction pipeline:
```python
from reclaim.returns.extractor import ExtractionPipeline
pipeline = ExtractionPipeline()
result = pipeline.process_email(email_content)
```

### Database Queries
Always use the infrastructure module:
```python
from reclaim.infrastructure.database import get_db_connection
with get_db_connection() as conn:
    # queries here
```

## Known Issues & Tech Debt

See `BACKLOG.md` for the full prioritized list. Key items:

### Resolved since last audit (verified 2026-12-20)
- **User authentication is implemented**: `reclaim/api/middleware/user_auth.py` verifies Google OAuth tokens (audience-checked, TTL-cached), and `AuthenticatedUser.id` is threaded through to `ReturnCard.user_id` in `reclaim/api/routes/extract.py`.
- **Extension XSS mitigated**: untrusted fields rendered into the sidebar (`merchant_display_name`, `item_summary`, dialog text) are passed through `escapeHtml()` before being placed in `innerHTML` (`extension/returns-sidebar-inner.js`).
- **LLM cost budgeting exists**: `reclaim/infrastructure/llm_budget.py` (`check_budget` / `record_llm_call`), wired into `extractor.py`.
- `datetime.utcnow()` no longer appears anywhere in the codebase.

### Critical (P0) - Must fix before production
- **Live bug: per-user LLM rate limiter was broken** — `_check_llm_rate_limit` in `reclaim/api/routes/extract.py` read `user.user_id`, but `AuthenticatedUser` only has `.id`. Every request hitting the dependency raised `AttributeError`. Fixed 2026-12-20.
- **Dead code from the pre-stateless architecture deleted** (2026-12-20, see `DEAD_CODE_AUDIT.md`): the orphaned `reclaim/gmail/` package, `reclaim/storage/user_credentials_repository.py`/`cloud.py`/`models.py`/`checkpoint.py`, `reclaim/infrastructure/{retry,circuitbreaker,idempotency,auth}.py`, `reclaim/runtime/`, and `reclaim/api/middleware/auth.py` — none were reachable from `reclaim/api/app.py`, and several depended on a `BaseRepository` stub that unconditionally raised `NotImplementedError`.

### High Priority (P1) - Fix before scaling
- In-memory rate limiting (`TTLCache`) doesn't work with multiple Cloud Run instances
- `mypy` is configured but not enforcing (`disallow_untyped_defs = false`, `check_untyped_defs = false`) — type checking is advisory only
- Test coverage is concentrated almost entirely in the extraction pipeline (`test_extraction_pipeline.py`); no test coverage for auth or rate limiting

## Architecture Review Notes

**Scores**: Architecture 7/10, Code Quality 5/10

**Strengths**:
- Well-designed 3-stage pipeline (cost-optimized)
- Good observability (telemetry, structured logging)
- Proper SQLite concurrency (`@retry_on_db_lock`)
- Clean module boundaries and repository pattern

**Weaknesses**:
- Security gaps (auth, user isolation, XSS)
- Scalability limitations (in-memory state, ephemeral DB)
- Test coverage gaps

## Agents

Custom agents are available in `.claude/agents/`:
- **architecture-advisor**: Design decisions, technology comparisons, refactoring strategy
- **code-reviewer**: Security vulnerabilities, error handling, code quality

Use via Task tool with appropriate prompts.
