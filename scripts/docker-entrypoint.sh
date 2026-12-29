#!/bin/sh
# Starts a virtual display when GenOffice is in the image (its renders open a hidden window), then the server.
set -e
if command -v Xvfb >/dev/null 2>&1 && [ -z "$DISPLAY" ]; then
  Xvfb :99 -screen 0 1280x1024x24 -nolisten tcp >/dev/null 2>&1 &
  export DISPLAY=:99
fi
exec node --import tsx server/index.ts
