# git
Automated git calls always pass `-c core.hooksPath=/dev/null` and run with a minimal environment. Never run git against a registered checkout without the GitSpawn sanitizer.
