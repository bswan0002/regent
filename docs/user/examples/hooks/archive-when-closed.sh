#!/bin/sh
# Role hook (post-detach): archive the Thread when you close it. Exit 2: it still
# has work, so regent left it live.
set -eu
id=$(jq -r .thread.id)
regent archive --if-idle "$id" || [ $? -eq 2 ]
