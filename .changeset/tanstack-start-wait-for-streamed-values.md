---
"@apollo/client-integration-tanstack-start": patch
---

When the browser starts hydrating before the stream has delivered the value the server rendered a hook with, wait for that value instead of hydrating with the client's own value and mismatching the server HTML.
