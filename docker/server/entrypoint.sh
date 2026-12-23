#!/bin/sh
# Prepare the data folder and graph schema (safe to repeat), then serve. Any other command runs as kg:
#   docker compose exec server kg help
set -e
if [ "$#" -eq 0 ] || [ "$1" = "serve" ]; then
  kg init
  exec kg serve
fi
exec kg "$@"
