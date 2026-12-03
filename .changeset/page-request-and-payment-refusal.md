---
"@understudy/protocol": minor
"@understudy/connector": minor
---

Add the `page-request-v1` capability for declarative same-origin JSON requests
in unattended sessions. GET uses the read path. An explicitly permitted write
uses prepare and grant. Durable command and connector records retain the HTTP
status and omit the response body.

Report `payment_refused` for blocked payment input and `security_check` when the
browser encounters a CAPTCHA or verification-code prompt.
