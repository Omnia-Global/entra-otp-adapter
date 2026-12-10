'use strict';

// Omnia Connect adapter. Contract: Omnia Connect "Delivering Microsoft Entra sign-in codes
// by SMS (v1)", POST /api/entra-otp/v1/messages with a per-tenant bearer token.
// SMS only: Omnia Connect offers no voice channel, so a voice request is refused here,
// before any request is built or sent.

const { OUTCOME, ProviderResult, classifyFailure } = require('../providerResult');

const SECRET_NAME = 'omnia-api-key-secret';
// Omnia Connect accepts a reference of up to 128 characters; this is the shape it is sent in.
const REFERENCE_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
// Every reason Omnia Connect documents. Only these fixed words are ever kept from a body.
const REASONS = new Set([
    'invalid_request', 'invalid_number', 'unsupported_channel', 'provider_rejected',
    'destination_not_allowed', 'recipient_limit', 'opted_out',
    'client_limit', 'no_capacity', 'rate_limited',
    'provider_unavailable', 'not_connected', 'provider_timeout',
]);

function bearerToken(credential) {
    const token = credential?.mode === 'apiKey' && typeof credential.secret === 'string'
        ? credential.secret.trim() : '';
    // A token is one printable run; anything else would corrupt the header.
    if (!token || !/^[\x21-\x7e]+$/.test(token)) throw new Error('credential unusable');
    return token;
}

// The documented answers, by HTTP status: the body's status word each must carry,
// and what the Function reports for it.
function recognize(providerHttpStatus, payload) {
    const ok = payload.ok;
    const status = payload.status;
    switch (providerHttpStatus) {
        case 200:
            return ok === true && status === 'accepted'
                ? { outcome: OUTCOME.CONTINUE, name: 'accepted' } : null;
        case 400:
            return ok === false && status === 'rejected'
                ? { outcome: OUTCOME.FAIL, name: 'rejected' } : null;
        case 401:
            return ok === false ? { outcome: OUTCOME.FAIL, name: 'unauthorized' } : null;
        case 422:
            return ok === false && status === 'blocked'
                ? { outcome: OUTCOME.BLOCK, name: 'blocked' } : null;
        case 429:
            return ok === false && status === 'throttled'
                ? { outcome: OUTCOME.FAIL, name: 'throttled' } : null;
        case 502:
            return ok === false && status === 'failed'
                ? { outcome: OUTCOME.FAIL, name: 'failed' } : null;
        case 504:
            // The carrier did not answer: the text may have left, so report a timeout.
            return ok === false && status === 'failed' && payload.reason === 'provider_timeout'
                ? { outcome: OUTCOME.FAIL, name: 'failed', httpStatus: 504 } : null;
        default:
            return null;
    }
}

const provider = Object.freeze({
    name: 'omnia',
    authenticationMode: 'apiKey',
    credentialSpec: Object.freeze({ mode: 'apiKey', keyVaultSecretName: SECRET_NAME }),

    createRequest({ channel, endpoint, delivery, credential }) {
        if (channel !== 'sms') throw new Error('unsupported channel');
        const token = bearerToken(credential);
        // The message goes exactly as Microsoft Entra ID wrote it. The separate otp,
        // nonce and riskContext values are never sent.
        const body = {
            channel: 'sms',
            to: delivery.phoneNumber,
            message: delivery.message,
        };
        // The PER-ATTEMPT id (x-ms-client-request-id, else this invocation's id), never the
        // correlation id: Omnia Connect answers a repeated reference without sending again,
        // and a user's "resend code" may share a correlation id with the first attempt.
        if (typeof delivery.messageId === 'string'
            && REFERENCE_PATTERN.test(delivery.messageId)) {
            body.reference = delivery.messageId;
        }
        if (typeof delivery.locale === 'string' && delivery.locale.trim()) {
            body.locale = delivery.locale;
        }
        return {
            url: endpoint,
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify(body),
        };
    },

    interpretResponse(response) {
        const payload = response.validJson && response.json && typeof response.json === 'object'
            && !Array.isArray(response.json) ? response.json : {};
        const recognized = response.validJson ? recognize(response.providerHttpStatus, payload) : null;
        const reason = typeof payload.reason === 'string' && REASONS.has(payload.reason)
            ? payload.reason : null;
        const outcome = recognized && (recognized.outcome !== OUTCOME.CONTINUE || response.ok)
            ? recognized.outcome : OUTCOME.FAIL;
        const fields = {
            outcome,
            statusRecognized: !!recognized,
            providerHttpStatus: response.providerHttpStatus,
            // Omnia Connect's delivery UUID, which its support looks a delivery up by.
            providerMessageId: typeof payload.id === 'string' && payload.id ? payload.id : null,
            providerStatusName: recognized ? reason || recognized.name : null,
            providerStatusDescription: recognized ? reason : null,
            failureReason: classifyFailure({
                providerHttpStatus: response.providerHttpStatus,
                outcome,
                statusRecognized: !!recognized,
                validJson: response.validJson,
            }),
        };
        // Anything this contract does not document, a 404 (the service is switched off)
        // and other 4xx included, is a provider failure, never a client error.
        if (!recognized) fields.httpStatus = 502;
        else if (recognized.httpStatus) fields.httpStatus = recognized.httpStatus;
        return new ProviderResult(fields);
    },
});

module.exports = provider;
