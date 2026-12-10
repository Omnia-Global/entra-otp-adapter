# Omnia Connect: SMS sign-in codes for Microsoft Entra ID

This repository is Microsoft's Bring Your Own Telephony (BYOT) sample with one provider added:
**Omnia Connect** (provider ID `omnia`). Microsoft Entra ID sends each SMS sign-in code to an
Azure Function in your own subscription. The Function decrypts it and hands the message to
Omnia Connect, which texts it to the user.

    Microsoft Entra ID -> Azure Function (your subscription) -> Omnia Connect -> the user's phone

This page is the Omnia-specific runbook. Microsoft's own steps are in
[Set up SMS and voice with your own telephony provider by using APIs](docs/Set%20up%20SMS%20and%20voice%20with%20your%20own%20telephony%20provider%20by%20using%20APIs%20-%20BYOT.md)
and the [setup reference](setup/docs/README.md). Where this page and those differ, Microsoft's
pages win for the Microsoft side.

> **Before you start:** make sure every administrator has Microsoft Authenticator or a passkey
> registered, not only SMS. If SMS delivery has a problem during the rollout, an administrator
> who can only sign in by SMS can be locked out of the tenant.

## What you get from Omnia

- **One token** for your tenant: `oeo_` followed by 64 hexadecimal characters. Omnia staff
  create it and give it to you **once**. Omnia keeps only a fingerprint of it; a lost token is replaced, not recovered.
- The token goes **only** into the Key Vault secret named `omnia-api-key-secret` (step 3). Never
  put it in an app setting, a setup argument, a script, a ticket, chat or email body.
- Your credential has its own daily limit and its own list of allowed destinations
  (Australian numbers, `+61`, unless agreed otherwise).

## Prerequisites

From Microsoft's customer guide:

- A Microsoft Entra workforce tenant.
- An Azure subscription with a valid payment method (the Function runs there and is billed to
  you; see [cost calculator](docs/COST-CALCULATOR.md)).
- Azure Cloud Shell in PowerShell mode (recommended), or PowerShell 7.0+ with Azure CLI 2.61+.
- A test user with a phone number registered for SMS authentication.
- These roles (see [required permissions](docs/Set%20up%20SMS%20and%20voice%20with%20your%20own%20telephony%20provider%20by%20using%20APIs%20-%20BYOT.md#required-permissions)):
  permission to register applications; subscription **Owner** (or Contributor + Role Based
  Access Control Administrator); **Privileged Role Administrator** during deployment;
  **Authentication Policy Administrator** to change the SMS policy.

From Omnia: the token above, and this repository's published commit and package (step 2).

## Step 1: Check the token

Before deploying anything, check that the token works. This sends no text.

```bash
read -rs OMNIA_TOKEN   # paste the token, press Enter (keeps it out of shell history)
curl -sS -H "Authorization: Bearer $OMNIA_TOKEN" \
  https://crm.omniaglobal.com.au/api/entra-otp/v1/ping
unset OMNIA_TOKEN
```

| Answer | Meaning |
| --- | --- |
| `{"ok":true,"channels":["sms"]}` | The token is good. Continue. |
| `401 {"ok":false}` | The token is wrong, revoked or mistyped. Ask Omnia. |
| `404 {"error":"Not found."}` | The service is not switched on yet. Ask Omnia. |

## Step 2: Deploy the Function

In Azure Cloud Shell (PowerShell). The commit and the package below are the ones Omnia tested;
use them exactly unless Omnia gives you newer values:

```powershell
$repository = 'Omnia-Global/entra-otp-adapter'
$revision   = '6059272ab0b3601b57882cea0ada37c2417bd685'   # the commit Omnia tested

Invoke-WebRequest `
    -Uri "https://raw.githubusercontent.com/$repository/$revision/setup/Setup-Epp.ps1" `
    -OutFile .\Setup-Epp.ps1

# Review the downloaded script before running it.
.\Setup-Epp.ps1 -SourceRepository $repository -SourceRef $revision `
    -Provider omnia -Language javascript `
    -PackagePath 'https://github.com/Omnia-Global/entra-otp-adapter/releases/download/epp-packages-3-1-javascript/released-package.zip'
```

- `-Language javascript` is the only runtime Omnia provides. The package's SHA-256 is
  `870f091d28ebfb9882aced28ae6bde9ca82cda573b2f75784e78f09838082f52` (also in the release's
  `SHA256SUMS.txt`).
- Setup asks for the tenant, subscription, application, Azure region and hosting plan, shows the
  full plan, and changes nothing until you approve it. Microsoft recommends the Azure region
  closest to your tenant (Australia East for an Australian tenant) and the Flex Consumption plan
  with one always-ready instance.
- The token is **not** a setup argument and setup never asks for it. Setup creates the Key Vault
  secret `omnia-api-key-secret` as a **disabled placeholder**.
- Save the deployment summary (`deployment-*.json`): you need `endpointUrl` and `applicationId`
  in step 4. Keep it in restricted storage.
- Rerun setup with the same tenant, subscription, application and resource prefix.
- Omnia's profile supports the **global** route only. A tenant whose Microsoft Entra data
  boundary is the EU is refused by setup before anything is changed.

## Step 3: Put the token in Key Vault

1. Azure portal > **Key Vault** (the one in the deployment summary) > **Secrets** >
   `omnia-api-key-secret`.
2. **New Version**, paste the token, make sure the new version is **enabled**. Never enable the
   placeholder version.
3. Do not edit the secret while setup is running.

The Function reads the secret's current (newest) version on each live request, and refuses to
send if that version is disabled or empty. To change the token later,
add a new version the same way, then ask Omnia to revoke the old one.

## Step 4: Turn it on in Microsoft Entra ID, in evaluation mode first

Follow [Activate the endpoint](setup/docs/README.md#activate-the-endpoint) with an
**Authentication Policy Administrator** in Graph Explorer (beta):

1. **Back up** the current SMS policy: `GET`
   `https://graph.microsoft.com/beta/policies/authenticationMethodsPolicy/authenticationMethodConfigurations/sms`
   and save the whole response.
2. **Evaluation:** `PATCH` the same URL with this body (from the setup reference), using
   `endpointUrl` and the application client ID from your deployment summary. Keep your existing
   `includeTargets` and other settings as they are.

   ```json
   {
     "@odata.type": "#microsoft.graph.smsAuthenticationMethodConfiguration",
     "telecomProviderSettings": {
       "url": "https://<function-host>/api/SendOtp",
       "appId": "<application-client-id>",
       "isEvaluationModeEnabled": true,
       "migrationPercentage": 1
     }
   }
   ```

   Expect `204 No Content`, then `GET` again and compare. Evaluation checks that Microsoft can
   reach and decrypt to your Function; **it does not contact Omnia and sends no text**.
3. **Test evaluation:** sign in as the test user with SMS. In the Function App > Functions >
   SendOtp > Invocations, the request completed `200`; in Entra Audit logs (Service: Azure MFA),
   DeliveryMethod is `TelephonyProviderEvaluation`.
4. **First live traffic:** `PATCH` the four `telecomProviderSettings` values again with
   `"isEvaluationModeEnabled": false` and a low `migrationPercentage` (for example `1`). Sign in
   as the test user: the code arrives from an Omnia number, the invocation is `200`, and the
   audit log shows `TelephonyProvider`. At a low percentage only some sign-ins use Omnia, so try
   a few times.
5. **Raise `migrationPercentage` in steps** to `100`, changing nothing else, and check sign-ins
   after each step. Microsoft asks you not to linger: its own SMS delivery ends on
   1 February 2027.

Configure **SMS only**. Do not point the Voice method at this Function: Omnia Connect has no
voice channel and every voice request fails (`502`) without being sent.

**Rollback:** `PATCH` `migrationPercentage` to `0`, or restore the saved settings (build the
PATCH from them; do not send the whole GET response). See
[rollback](setup/docs/README.md#rollback-and-decommissioning).

## What Omnia's answers mean for the user

| Omnia Connect answers | The Function tells Entra | What it means |
| --- | --- | --- |
| `200` `accepted` | `200` | The carrier took the text. Not proof it reached the phone. |
| `400` `rejected` (`invalid_number`, `invalid_request`, `unsupported_channel`, `provider_rejected`) | `400` | The number or request cannot be sent. Check the user's registered number. |
| `401` | `400` | The token in Key Vault is wrong or revoked. Nobody gets codes until it is fixed. |
| `422` `blocked` (`destination_not_allowed`, `recipient_limit`, `opted_out`) | `422` | Refused on purpose: a number outside your allowed countries, too many codes to one number, or the user replied STOP (they text START to the same number to undo it). |
| `429` `throttled` (`client_limit`, `no_capacity`, `rate_limited`) | `429` | Your daily or per-minute allowance is used up, or every Omnia sending number is at its cap. Tell Omnia. |
| `502` `failed` (`provider_unavailable`, `not_connected`) | `502` | Nothing was sent; Omnia's carrier link is down. |
| `504` `failed` (`provider_timeout`) | `504` | The carrier did not answer in time. The text **may** have been sent: do not resend at once. |
| No answer within 2.5 s | `504` | As above. |
| Anything else (including `404`: service switched off) | `502` | Treated as a failure. |

Each answer from Omnia carries a delivery `id`; the Function logs it as `providerMessageId`.
Quote it to Omnia support. Never send Omnia (or anyone) the phone number, the message, the code,
the token or raw logs.

What Entra does after a non-`200` answer (whether the user is offered another method or
Microsoft's own delivery) is decided by Microsoft Entra ID, not by Omnia: **to confirm** with
Microsoft for your tenant.

## Limits

- **SMS only.** Voice codes need another provider.
- **Australian mobile numbers by default** (`+61`); other countries only by agreement with Omnia.
- **No delivery receipts.** `accepted` means the carrier took the text; Omnia cannot confirm it
  reached the handset, and gives no delivery-time guarantee.
- Daily and per-minute limits per tenant, and limits per recipient (anti-SMS-pumping). Agree
  the daily limit with Omnia before going to 100%.
- The Function waits at most 2.5 seconds for Omnia and makes one attempt.

## To confirm

- Entra's behaviour after a failed or blocked delivery (fallback, user message) during and after
  migration.
