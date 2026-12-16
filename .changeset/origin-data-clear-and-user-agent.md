---
"@understudy/protocol": minor
---

Add the `origin-data-clear-v1` capability and the `clear_origin_data` session command, which deletes cookies, local storage, IndexedDB and cache storage for the lease's allowed origins only.

Add the `user-agent-v1` capability and the optional `userAgentSuffix` provision field, which sets the browser's own user agent plus the suffix on the owned tab and each auto-attached child target.
