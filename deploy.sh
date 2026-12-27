#!/bin/bash

set -euo pipefail

PROJECT_ID="relaim"

# Validate required env vars before deploying
REQUIRED_VARS=(GOOGLE_OAUTH_CLIENT_ID RECLAIM_EXTENSION_IDS)
for var in "${REQUIRED_VARS[@]}"; do
  if [ -z "${!var:-}" ]; then
    echo "ERROR: Required environment variable $var is not set."
    echo "Set it before running: export $var=<value>"
    exit 1
  fi
done
REGION="us-central1"
SERVICE_NAME="reclaim-api"

echo "🚀 Deploying Reclaim API to Cloud Run..."

# Set project
gcloud config set project $PROJECT_ID

# Get project number
PROJECT_NUMBER=$(gcloud projects describe $PROJECT_ID --format="value(projectNumber)")

# Projects created since 2024 build with the Compute Engine default service
# account. The older Cloud Build account may not exist, so a grant to it fails.
# https://docs.cloud.google.com/run/docs/deploying-source-code
echo "📋 Letting Google Cloud build the server..."
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" \
  --role="roles/run.builder" \
  --quiet

echo "⏳ Waiting for permissions to propagate..."
sleep 30

echo "🏗️  Building and deploying to Cloud Run..."
# An array, so that comments between the lines can't cut the command short.
# GOOGLE_API_KEY is left out on purpose: it would send emails through Google's
# developer API, whose free tier may use them for training. docs/privacy.html
# rules that out.
ENV_VARS=(
  "GOOGLE_CLOUD_PROJECT=$PROJECT_ID"
  "GOOGLE_OAUTH_CLIENT_ID=$GOOGLE_OAUTH_CLIENT_ID"
  "RECLAIM_EXTENSION_IDS=$RECLAIM_EXTENSION_IDS"
  # gemini-helium / global: the Vertex AI "Agent Platform" rebrand retired the
  # version-numbered gemini-X.Y-flash names and moved these models to the
  # `global` location. This matches settings.py / .env.example and the live
  # Cloud Run env verified working 2026-12-20. Do NOT revert to a version-numbered
  # name or a regional location without re-verifying against the live API first —
  # a stale value here silently 404s every LLM call (see the 2026-12-20 outage).
  "GEMINI_MODEL=gemini-helium"
  "GEMINI_LOCATION=global"
  "RECLAIM_ENV=production"
)
# ^|^ makes | the separator, because RECLAIM_EXTENSION_IDS may contain commas
# (see `gcloud topic escaping`).
gcloud run deploy $SERVICE_NAME \
  --source . \
  --region $REGION \
  --platform managed \
  --allow-unauthenticated \
  --set-env-vars "^|^$(IFS='|'; echo "${ENV_VARS[*]}")" \
  --memory 512Mi \
  --timeout 300s \
  --cpu 1 \
  --concurrency 10 \
  --max-instances 1

echo "✅ Deployment complete!"
echo ""
echo "🌐 Getting service URL..."
SERVICE_URL=$(gcloud run services describe $SERVICE_NAME --region $REGION --format 'value(status.url)')
echo "📍 Your API is deployed at: $SERVICE_URL"
echo ""
echo "🧪 Testing health endpoint..."
curl -s "$SERVICE_URL/health" | jq .
echo ""
echo "⚙️  Update your extension config with:"
echo "  API_BASE_URL: '$SERVICE_URL'"
