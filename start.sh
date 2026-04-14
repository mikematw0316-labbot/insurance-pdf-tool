#!/bin/bash
cd "$(dirname "$0")"

# Install dependencies if needed
if [ ! -d "node_modules" ]; then
  echo "📦 安裝套件中..."
  npm install
  echo "🌐 安裝 Playwright Chromium..."
  npx playwright install chromium
fi

echo "🚀 啟動伺服器..."
node server.js
