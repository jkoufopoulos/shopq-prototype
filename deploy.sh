#!/bin/bash

set -euo pipefail

PROJECT_ID="relaim"

# Validate required env vars before deploying
REQUIRED_VARS=(GOOGLE_API_KEY GOOGLE_OAUTH_CLIENT_ID RECLAIM_EXTENSION_IDS)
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

echo "📋 Granting permissions to Cloud Build service account..."
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com" \
  --role="roles/storage.admin" \
  --quiet

gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com" \
  --role="roles/run.admin" \
  --quiet

gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member="serviceAccount:${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com" \
  --role="roles/iam.serviceAccountUser" \
  --quiet

echo "⏳ Waiting for permissions to propagate..."
sleep 30

echo "🏗️  Building and deploying to Cloud Run..."
gcloud run deploy $SERVICE_NAME \
  --source . \
  --region $REGION \
  --platform managed \
  --allow-unauthenticated \
  --set-env-vars GOOGLE_CLOUD_PROJECT=$PROJECT_ID,\
GOOGLE_API_KEY=${GOOGLE_API_KEY},\
GOOGLE_OAUTH_CLIENT_ID=${GOOGLE_OAUTH_CLIENT_ID},\
RECLAIM_EXTENSION_IDS=${RECLAIM_EXTENSION_IDS},\
# gemini-helium / global: the Vertex AI "Agent Platform" rebrand retired the
# version-numbered gemini-X.Y-flash names and moved these models to the
# `global` location. This matches settings.py / .env.example and the live
# Cloud Run env verified working 2026-12-20. Do NOT revert to a version-numbered
# name or a regional location without re-verifying against the live API first —
# a stale value here silently 404s every LLM call (see the 2026-12-20 outage).
GEMINI_MODEL=gemini-helium,\
GEMINI_LOCATION=global,\
RECLAIM_ENV=production \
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
