'use strict';

const { test, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('node:module');
const { CompactEncrypt } = require('jose');
const { SecretClient } = require('@azure/keyvault-secrets');
const { OtpDelivery } = require('../src/functions/delivery');
const { OUTCOME } = require('../src/functions/providerResult');
const providers = require('../src/functions/providers');
const jwe = require('../src/functions/jwe');
const { CredentialTokenService, credentialTokenService } = require('../src/functions/credentials');
const profile = require('../../setup/providers/omnia.json');
const catalog = require('../../setup/providers/catalog.json');

const omnia = providers.selectProvider('omnia');
const ENDPOINT = 'https://crm.omniaglobal.com.au/api/entra-otp/v1/messages';
const TOKEN = `oeo_${'a1'.repeat(32)}`;
const MESSAGE = '  Use verification code 012345 for Microsoft authentication.\n';
const UUID = '9b2f6c1e-3d4a-4b5c-8d9e-0f1a2b3c4d5e';

const delivery = (overrides = {}) => new OtpDelivery({
    phoneNumber: '+61412345678',
    message: MESSAGE,
    otp: '012345',
    channel: 'sms',
    messageId: 'client-request-id',
    correlationId: 'entra-correlation-id',
    locale: 'en-AU',
    riskContext: { scenario: 'sign-in', ipAddress: '203.0.113.10' },
    ...overrides,
});
const input = (overrides = {}) => ({
    channel: 'sms',
    endpoint: ENDPOINT,
    delivery: delivery(),
    credential: { mode: 'apiKey', secret: TOKEN, identity: '' },
    env: {},
    ...overrides,
});
const response = (providerHttpStatus, json, validJson = true) => ({
    providerHttpStatus,
    ok: providerHttpStatus >= 200 && providerHttpStatus < 300,
    json: validJson ? json : null,
    validJson,
    elapsedMs: 1,
});

// ---- Registration and profile -------------------------------------------------------------

test('omnia is registered as an SMS-only API-key provider matching its setup profile', () => {
    assert.equal(providers.selectProvider(' OMNIA '), omnia);
    assert.equal(providers.omnia, omnia);
    assert.ok(Object.isFrozen(omnia) && Object.isFrozen(omnia.credentialSpec));
    assert.equal(omnia.name, 'omnia');
    assert.equal(omnia.authenticationMode, 'apiKey');
    assert.deepEqual(omnia.credentialSpec, { mode: 'apiKey', keyVaultSecretName: 'omnia-api-key-secret' });

    const { deployment } = profile;
    assert.equal(deployment.enabled, true);
    assert.equal(deployment.providerName.toLowerCase(), 'omnia');
    assert.deepEqual(deployment.languages, ['javascript']);
    assert.deepEqual(deployment.supportedEndpointRegions, ['global']);
    assert.deepEqual(deployment.authentication, {
        mode: omnia.authenticationMode,
        keyVaultSecretName: omnia.credentialSpec.keyVaultSecretName,
    });
    assert.equal(Object.hasOwn(deployment, 'tenantId'), false);
    assert.deepEqual(Object.keys(deployment.routes), ['global']);
    assert.deepEqual(deployment.routes.global, {
        smsEndpoint: ENDPOINT,
        voiceEndpoint: ENDPOINT,
        timeoutMilliseconds: 2500,
        retryIntervalSeconds: 30,
    });
    assert.deepEqual(catalog.providers.filter((entry) => entry.id === 'omnia'),
        [{ id: 'omnia', displayName: 'Omnia Connect', file: 'omnia.json' }]);
});

// ---- createRequest ------------------------------------------------------------------------

test('createRequest posts the message exactly as Entra wrote it, with the bearer token', () => {
    const request = omnia.createRequest(input());
    assert.deepEqual(Object.keys(request).sort(), ['body', 'headers', 'method', 'url']);
    assert.equal(request.url, ENDPOINT);
    assert.equal(request.method, 'POST');
    assert.deepEqual(request.headers, {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
    });
    assert.equal(request.body, JSON.stringify({
        channel: 'sms',
        to: '+61412345678',
        message: MESSAGE,
        reference: 'client-request-id',
        locale: 'en-AU',
    }));
    const body = JSON.parse(request.body);
    assert.equal(body.message, MESSAGE, 'no trimming: leading spaces and the trailing newline stay');
    assert.match(body.message, /code 012345 /, 'the leading zero of the code is untouched');
});

test('createRequest never sends the separate otp, nonce or risk context', () => {
    const request = omnia.createRequest(input({
        delivery: delivery({ otp: '000999', riskContext: { scenario: 'PRIVATE-SCENARIO', ipAddress: '198.51.100.7' } }),
    }));
    const body = JSON.parse(request.body);
    assert.deepEqual(Object.keys(body).sort(), ['channel', 'locale', 'message', 'reference', 'to']);
    assert.doesNotMatch(request.body, /otp|nonce|risk|scenario|ipAddress|000999|PRIVATE|198\.51/i);
});

test('createRequest sends a reference only when it fits Omnia Connect\'s rule', () => {
    const maximal = `${'A'.repeat(64)}._:-${'9'.repeat(60)}`;
    assert.equal(maximal.length, 128);
    for (const messageId of [UUID, 'a', maximal, 'abc.DEF_1:2-3']) {
        const body = JSON.parse(omnia.createRequest(input({ delivery: delivery({ messageId }) })).body);
        assert.equal(body.reference, messageId);
    }
    for (const messageId of [
        undefined, null, '', ' ', ` ${UUID}`, `${UUID}\n`, 'a b', 'a/b', 'a#b', 'ünïcode',
        `${maximal}x`, 12345, { id: UUID },
    ]) {
        const body = JSON.parse(omnia.createRequest(input({ delivery: delivery({ messageId }) })).body);
        assert.equal(Object.hasOwn(body, 'reference'), false, `omit ${JSON.stringify(messageId)}`);
        assert.equal(body.message, MESSAGE);
    }
});

test('createRequest sends the locale only when one is present', () => {
    for (const locale of [undefined, null, '', '   ', 7]) {
        const body = JSON.parse(omnia.createRequest(input({ delivery: delivery({ locale }) })).body);
        assert.equal(Object.hasOwn(body, 'locale'), false);
    }
    const body = JSON.parse(omnia.createRequest(input({ delivery: delivery({ locale: 'fr-FR' }) })).body);
    assert.equal(body.locale, 'fr-FR');
});

test('createRequest uses the configured endpoint unchanged', () => {
    const endpoint = 'https://omnia.example.test/api/entra-otp/v1/messages';
    assert.equal(omnia.createRequest(input({ endpoint })).url, endpoint);
});

test('createRequest refuses voice and any other channel', () => {
    for (const channel of ['voice', 'VOICE', 'SMS', '', undefined, 2]) {
        assert.throws(() => omnia.createRequest(input({ channel })), /unsupported channel/);
    }
});

test('createRequest refuses an unusable credential without leaking it', () => {
    for (const credential of [
        undefined, null, {}, { mode: 'oauth', accessToken: TOKEN }, { mode: 'apiKey', secret: '' },
        { mode: 'apiKey', secret: '   ' }, { mode: 'apiKey', secret: 'oeo_a b' },
        { mode: 'apiKey', secret: 'oeo_a\r\nX-Injected: 1' }, { mode: 'apiKey', secret: 42 },
    ]) {
        assert.throws(() => omnia.createRequest(input({ credential })), (error) => {
            assert.doesNotMatch(String(error.message), /oeo_|Injected/);
            return true;
        });
    }
    const padded = omnia.createRequest(input({ credential: { mode: 'apiKey', secret: `  ${TOKEN}\n` } }));
    assert.equal(padded.headers.Authorization, `Bearer ${TOKEN}`, 'a pasted newline is not sent');
});

// ---- interpretResponse --------------------------------------------------------------------

const documented = [
    {
        name: '200 accepted', http: 200,
        body: { ok: true, status: 'accepted', id: UUID, duplicate: false },
        outcome: OUTCOME.CONTINUE, endpoint: 200, statusName: 'accepted', failure: null,
    },
    {
        name: '200 accepted duplicate', http: 200,
        body: { ok: true, status: 'accepted', id: UUID, duplicate: true },
        outcome: OUTCOME.CONTINUE, endpoint: 200, statusName: 'accepted', failure: null,
    },
    ...['invalid_request', 'invalid_number', 'unsupported_channel', 'provider_rejected'].map((reason) => ({
        name: `400 ${reason}`, http: 400,
        body: { ok: false, status: 'rejected', reason, id: UUID },
        outcome: OUTCOME.FAIL, endpoint: 400, statusName: reason, failure: 'provider_http_error',
    })),
    {
        name: '401 no usable credential', http: 401, body: { ok: false },
        outcome: OUTCOME.FAIL, endpoint: 400, statusName: 'unauthorized', failure: 'provider_http_error', id: null,
    },
    ...['destination_not_allowed', 'recipient_limit', 'opted_out'].map((reason) => ({
        name: `422 ${reason}`, http: 422,
        body: { ok: false, status: 'blocked', reason, id: UUID },
        outcome: OUTCOME.BLOCK, endpoint: 422, statusName: reason, failure: 'provider_http_error',
    })),
    ...['client_limit', 'no_capacity'].map((reason) => ({
        name: `429 ${reason}`, http: 429,
        body: { ok: false, status: 'throttled', reason, id: UUID },
        outcome: OUTCOME.FAIL, endpoint: 429, statusName: reason, failure: 'provider_http_error',
    })),
    {
        name: '429 rate_limited (no delivery id)', http: 429,
        body: { ok: false, status: 'throttled', reason: 'rate_limited' },
        outcome: OUTCOME.FAIL, endpoint: 429, statusName: 'rate_limited', failure: 'provider_http_error', id: null,
    },
    ...['provider_unavailable', 'not_connected'].map((reason) => ({
        name: `502 ${reason}`, http: 502,
        body: { ok: false, status: 'failed', reason, id: UUID },
        outcome: OUTCOME.FAIL, endpoint: 502, statusName: reason, failure: 'provider_http_error',
    })),
    {
        name: '504 provider_timeout', http: 504,
        body: { ok: false, status: 'failed', reason: 'provider_timeout', id: UUID },
        outcome: OUTCOME.FAIL, endpoint: 504, statusName: 'provider_timeout', failure: 'provider_http_error',
    },
];

for (const row of documented) {
    test(`interpretResponse maps ${row.name} to endpoint ${row.endpoint}`, () => {
        const result = omnia.interpretResponse(response(row.http, row.body));
        assert.equal(result.outcome, row.outcome);
        assert.equal(result.httpStatus, row.endpoint);
        assert.equal(result.statusRecognized, true);
        assert.equal(result.providerHttpStatus, row.http);
        assert.equal(result.providerMessageId, row.id === null ? null : UUID);
        assert.equal(result.providerStatusName, row.statusName);
        assert.equal(result.failureReason, row.failure);
        assert.ok(Object.isFrozen(result));
    });
}

test('a 422 block is a block, never a client error or failure', () => {
    const result = omnia.interpretResponse(response(422, {
        ok: false, status: 'blocked', reason: 'opted_out', id: UUID,
    }));
    assert.equal(result.outcome, OUTCOME.BLOCK);
    assert.equal(result.failureReason, 'provider_http_error');
    assert.equal(result.httpStatus, 422);
});

const unrecognized = [
    ['404: the service is switched off', response(404, { error: 'Not found.' })],
    ['404 without a body', response(404, null, false)],
    ['200 with a non-JSON body', response(200, null, false)],
    ['200 with an HTML page', response(200, null, false)],
    ['200 with ok false', response(200, { ok: false, status: 'accepted', id: UUID })],
    ['200 with an unknown status', response(200, { ok: true, status: 'queued', id: UUID })],
    ['200 with ok as a string', response(200, { ok: 'true', status: 'accepted', id: UUID })],
    ['200 with an array', response(200, [{ ok: true, status: 'accepted' }])],
    ['200 with null', response(200, null)],
    ['201 accepted', response(201, { ok: true, status: 'accepted', id: UUID })],
    ['400 with a non-JSON body', response(400, null, false)],
    ['400 with an undocumented status', response(400, { ok: false, status: 'blocked', id: UUID })],
    ['401 with a non-JSON body', response(401, null, false)],
    ['401 claiming ok', response(401, { ok: true })],
    ['403', response(403, { ok: false })],
    ['405', response(405, { message: 'Method not allowed' })],
    ['419', response(419, { message: 'CSRF token mismatch.' })],
    ['422 with a rejected status', response(422, { ok: false, status: 'rejected', id: UUID })],
    ['422 Laravel validation body', response(422, { message: 'The to field is required.', errors: {} })],
    ['429 with a non-JSON body', response(429, null, false)],
    ['500', response(500, { message: 'Server Error' })],
    ['502 with a non-JSON body', response(502, null, false)],
    ['503 maintenance', response(503, { message: 'Service Unavailable' })],
    ['504 gateway page', response(504, null, false)],
    ['504 without provider_timeout', response(504, { ok: false, status: 'failed', reason: 'not_connected', id: UUID })],
    ['302 redirect', response(302, null, false)],
];

for (const [name, providerResponse] of unrecognized) {
    test(`interpretResponse treats ${name} as a provider failure (502)`, () => {
        const result = omnia.interpretResponse(providerResponse);
        assert.equal(result.outcome, OUTCOME.FAIL);
        assert.equal(result.httpStatus, 502);
        assert.equal(result.statusRecognized, false);
        assert.equal(result.providerStatusName, null);
        assert.equal(result.providerStatusDescription, null);
        assert.equal(result.failureReason, providerResponse.validJson
            ? providerResponse.ok ? 'unrecognized_provider_status' : 'provider_http_error'
            : 'invalid_provider_json');
    });
}

test('only documented reasons are kept; any other text is dropped', () => {
    const odd = omnia.interpretResponse(response(400, {
        ok: false, status: 'rejected', reason: 'PRIVATE +61412345678 012345', id: UUID,
    }));
    assert.equal(odd.httpStatus, 400);
    assert.equal(odd.providerStatusName, 'rejected');
    assert.equal(odd.providerStatusDescription, null);
    assert.doesNotMatch(JSON.stringify(odd), /PRIVATE|61412345678|012345/);
    const nonString = omnia.interpretResponse(response(200, { ok: true, status: 'accepted', id: 42 }));
    assert.equal(nonString.httpStatus, 200);
    assert.equal(nonString.providerMessageId, null);
});

// ---- Through the Function handler ---------------------------------------------------------

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
let handler;
const originalLoad = Module._load;
const registration = mock.method(Module, '_load', function (name, ...args) {
    if (name === './providers') {
        return { selectProvider: (...args) => providers.selectProvider(...args) };
    }
    if (name === './jwe') {
        return { decryptDeliveryContext: (...args) => jwe.decryptDeliveryContext(...args) };
    }
    if (name === '@azure/functions') {
        return {
            app: {
                hook: { appStart: () => {}, appTerminate: () => {} },
                http: (_name, options) => { handler = options.handler; },
            },
        };
    }
    return originalLoad.call(this, name, ...args);
});
try {
    require('../src/functions/SendOtp');
} finally {
    registration.mock.restore();
}

const envKeys = [
    'EPP_DECRYPTION_KEY_PEM', 'EPP_ENCRYPTION_KEY_ID', 'KEY_VAULT_URL', 'AZURE_CLIENT_ID',
    'EPP_PROVIDER_NAME', 'EPP_PROVIDER_AUTH_MODE', 'EPP_PROVIDER_SMS_ENDPOINT',
    'EPP_PROVIDER_VOICE_ENDPOINT', 'EPP_PROVIDER_TIMEOUT_MS', 'EPP_PROVIDER_TENANT_ID',
    'EPP_PROVIDER_SCOPE', 'EPP_OUTBOUND_CLIENT_ID', 'EPP_OUTBOUND_MI_CLIENT_ID',
];
const PHONE = '+61499988877';
const secretToken = `oeo_${'f0'.repeat(32)}`;
const context = {
    nonce: 'PRIVATE-NONCE',
    phoneNumber: PHONE,
    message: ' PRIVATE-MESSAGE code 054321 ',
    otp: '054321',
    locale: 'en-AU',
    riskContext: { scenario: 'PRIVATE-RISK', ipAddress: '192.0.2.44' },
};
let savedEnv;
let service;
let getSecret;
let fetchMock;
let records;
let reply;

beforeEach(() => {
    savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    for (const key of envKeys) delete process.env[key];
    const route = profile.deployment.routes.global;
    Object.assign(process.env, {
        EPP_DECRYPTION_KEY_PEM: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        KEY_VAULT_URL: 'https://unit-test.vault.azure.net',
        EPP_PROVIDER_NAME: 'omnia',
        EPP_PROVIDER_AUTH_MODE: profile.deployment.authentication.mode,
        EPP_PROVIDER_SMS_ENDPOINT: route.smsEndpoint,
        EPP_PROVIDER_VOICE_ENDPOINT: route.voiceEndpoint,
        EPP_PROVIDER_TIMEOUT_MS: String(route.timeoutMilliseconds),
    });
    service = new CredentialTokenService();
    mock.method(credentialTokenService, 'getCredentials', (...args) => service.getCredentials(...args));
    getSecret = mock.method(SecretClient.prototype, 'getSecret', async (name) => {
        assert.equal(name, 'omnia-api-key-secret');
        return { value: secretToken, properties: { enabled: true } };
    });
    reply = { status: 200, body: JSON.stringify({ ok: true, status: 'accepted', id: UUID, duplicate: false }) };
    fetchMock = mock.method(global, 'fetch', async () => ({
        ok: reply.status >= 200 && reply.status < 300,
        status: reply.status,
        text: async () => reply.body,
    }));
});

afterEach(() => {
    service.close();
    mock.restoreAll();
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

async function envelope(overrides = {}) {
    const encryptedDeliveryContext = await new CompactEncrypt(Buffer.from(JSON.stringify(context)))
        .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM' })
        .encrypt(publicKey);
    return {
        type: 'microsoft.mfa.otpDeliver.v1',
        channel: 1,
        mode: 1,
        correlationId: 'entra-correlation-id',
        encryptedDeliveryContext,
        ...overrides,
    };
}

async function invoke(body) {
    records = [];
    const capture = (value) => records.push(JSON.parse(value));
    const result = await handler({
        headers: { get: (name) => (name === 'x-ms-client-request-id' ? 'client-request-id' : null) },
        text: async () => JSON.stringify(body),
    }, { invocationId: 'function-invocation-id', log: capture, warn: capture, error: capture });
    // Logs carry none of the number, message, code, nonce, risk data or token. The Function's
    // answer carries none of them either, except the nonce Microsoft's contract returns on success.
    const sensitive = /PRIVATE|61499988877|054321|oeo_|192\.0\.2\.44/;
    assert.doesNotMatch(JSON.stringify(records), sensitive);
    const { nonce, ...answer } = result.jsonBody;
    assert.ok(nonce === undefined || (result.status === 200 && nonce === context.nonce));
    assert.doesNotMatch(JSON.stringify(answer), sensitive);
    return result;
}

const event = (name) => records.find((record) => record.eventName === name);

test('handler: a live SMS reaches Omnia Connect once, exactly as the contract describes', async () => {
    const body = await envelope();
    const result = await invoke(body);
    assert.equal(result.status, 200);
    assert.deepEqual(result.jsonBody, {
        nonce: context.nonce, correlationId: 'entra-correlation-id', providerStatus: 'accepted',
    });
    assert.equal(getSecret.mock.callCount(), 1);
    assert.equal(fetchMock.mock.callCount(), 1);
    const [url, options] = fetchMock.mock.calls[0].arguments;
    assert.equal(url, ENDPOINT);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.deepEqual(options.headers, {
        Authorization: `Bearer ${secretToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
    });
    assert.deepEqual(JSON.parse(options.body), {
        channel: 'sms',
        to: PHONE,
        message: context.message,
        // The per-attempt x-ms-client-request-id, not the envelope's correlation id.
        reference: 'client-request-id',
        locale: 'en-AU',
    });
    assert.equal(event('provider_request_started').providerTimeoutMs, 2500);
    assert.deepEqual([event('provider_selected').providerName, event('provider_selected').providerAuthMode],
        ['omnia', 'apiKey']);
    const processed = event('provider_response_processed');
    assert.equal(processed.providerMessageId, UUID);
    assert.equal(processed.providerStatus, 'accepted');
    assert.equal(processed.httpStatus, 200);
});

test('handler: evaluation reads no secret and calls nothing', async () => {
    const result = await invoke(await envelope({ mode: 2 }));
    assert.equal(result.status, 200);
    assert.equal(result.jsonBody.providerStatus, 'accepted');
    assert.deepEqual([getSecret.mock.callCount(), fetchMock.mock.callCount()], [0, 0]);
});

test('handler: a voice request fails without calling Omnia Connect', async () => {
    const result = await invoke(await envelope({ channel: 2 }));
    assert.equal(result.status, 502);
    assert.equal(result.jsonBody.error, 'provider_delivery_failed');
    assert.equal(result.jsonBody.nonce, undefined);
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.deepEqual([event('request_failed').failureStage, event('request_failed').failureReason],
        ['provider_request_build', 'request_build_failed']);
});

for (const [status, body, expected, error] of [
    [400, { ok: false, status: 'rejected', reason: 'invalid_number', id: UUID }, 400, 'provider_delivery_failed'],
    [401, { ok: false }, 400, 'provider_delivery_failed'],
    [422, { ok: false, status: 'blocked', reason: 'recipient_limit', id: UUID }, 422, 'provider_blocked'],
    [429, { ok: false, status: 'throttled', reason: 'no_capacity', id: UUID }, 429, 'provider_delivery_failed'],
    [502, { ok: false, status: 'failed', reason: 'not_connected', id: UUID }, 502, 'provider_delivery_failed'],
    [504, { ok: false, status: 'failed', reason: 'provider_timeout', id: UUID }, 504, 'provider_delivery_failed'],
    [404, { error: 'Not found.' }, 502, 'provider_delivery_failed'],
    [200, '<html>maintenance</html>', 502, 'provider_delivery_failed'],
]) {
    test(`handler: Omnia Connect ${status} ${typeof body === 'string' ? 'non-JSON' : body.reason || ''} answers Entra ${expected}`, async () => {
        reply = { status, body: typeof body === 'string' ? body : JSON.stringify(body) };
        const result = await invoke(await envelope());
        assert.equal(result.status, expected);
        assert.equal(result.jsonBody.error, error);
        assert.equal(result.jsonBody.nonce, undefined);
        assert.equal(fetchMock.mock.callCount(), 1);
    });
}

test('handler: Omnia Connect not answering in time is a 504', async () => {
    process.env.EPP_PROVIDER_TIMEOUT_MS = '20';
    fetchMock.mock.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const result = await invoke(await envelope());
    assert.equal(result.status, 504);
    assert.equal(result.jsonBody.error, 'provider_delivery_failed');
});

test('handler: a disabled placeholder secret never reaches Omnia Connect', async () => {
    getSecret.mock.mockImplementation(async () => ({
        value: 'CUSTOMER-ACTION-REQUIRED', properties: { enabled: false },
    }));
    const result = await invoke(await envelope());
    assert.equal(result.status, 502);
    assert.equal(fetchMock.mock.callCount(), 0);
});
