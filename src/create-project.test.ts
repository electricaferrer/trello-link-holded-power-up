// @ts-nocheck
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://power-up.test';

function formMarkup() {
  const html = readFileSync(resolve(__dirname, 'popups/create-project.html'), 'utf8');
  const body = html.match(/<body>([\s\S]*)<\/body>/)[1];
  return body.replace(/<script[\s\S]*?<\/script>/g, '');
}

function deferred() {
  let resolveFn;
  const promise = new Promise((r) => { resolveFn = r; });
  return { promise, resolve: resolveFn };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/**
 * Loads the embedded form as the card-back does. In JSDOM the frame is its own
 * parent, so what the form posts to its parent lands in `posted`, and JWT
 * requests are answered as the card-back would.
 */
async function loadForm(params = { name: 'Obra Nueva', contactId: 'contact-1', contactName: 'Cliente Uno' }, options = {}) {
  const query = new URLSearchParams({ embedded: '1', ...params });
  const dom = new JSDOM(`<!DOCTYPE html><body>${formMarkup()}</body>`, {
    url: `${ORIGIN}/src/popups/create-project.html?${query}`,
  });
  const posted = [];
  let jwtCount = 0;
  const sendJwt = () => {
    jwtCount += 1;
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'ef-proxy-jwt', jwt: `jwt-${jwtCount}` },
      origin: ORIGIN,
      source: dom.window,
    }));
  };
  dom.window.postMessage = (data, targetOrigin) => {
    posted.push({ data, targetOrigin });
    if (data?.type === 'ef-proxy-jwt-request') setTimeout(sendJwt, 0);
  };
  const projectResponses = [...(options.projectResponses || [])];
  const fetchImpl = vi.fn(async (url) => {
    if (String(url).includes('/contacts/search')) {
      const handler = options.contactSearch || (() => json({ total: 0, results: [] }));
      return handler(String(url));
    }
    const next = projectResponses.shift();
    return typeof next === 'function' ? next() : next;
  });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('fetch', fetchImpl);

  await import('./popups/create-project');
  sendJwt();

  const $ = (selector) => dom.window.document.querySelector(selector);
  return { dom, $, posted, fetchImpl };
}

function type(dom, input, value) {
  input.value = value;
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

function projectCalls(fetchImpl) {
  return fetchImpl.mock.calls.filter(([url]) => String(url).includes('/v2/projects'));
}

const created = { id: 'project-9', name: 'Obra Nueva', contactName: 'Cliente Uno', key: 'OBR9' };

describe('embedded create-project form', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('starts with the searched name and the card customer, ready to create (AC-7)', async () => {
    const { $ } = await loadForm();

    expect($('#name').value).toBe('Obra Nueva');
    expect($('#contact-selected-name').textContent).toBe('Cliente Uno');
    expect($('#contact-selected').hidden).toBe(false);
    expect($('#contact-picker').hidden).toBe(true);
    expect($('#submit-btn').textContent).toBe('Crear');
    expect($('#submit-btn').disabled).toBe(false);
  });

  it('keeps «Crear» disabled until the name has 1 to 200 characters after trimming (AC-7)', async () => {
    const { dom, $ } = await loadForm();
    const name = $('#name');
    const submit = $('#submit-btn');

    type(dom, name, '   ');
    expect(submit.disabled).toBe(true);
    type(dom, name, `  ${'a'.repeat(201)}  `);
    expect(submit.disabled).toBe(true);
    expect($('#name-hint').hidden).toBe(false);
    type(dom, name, `  ${'a'.repeat(200)}  `);
    expect(submit.disabled).toBe(false);
    expect($('#name-hint').hidden).toBe(true);
    type(dom, name, 'x');
    expect(submit.disabled).toBe(false);
  });

  it('needs a customer: without the card one it searches with the contact search and enables «Crear» once picked (AC-7)', async () => {
    const { dom, $, fetchImpl } = await loadForm({ name: 'Obra Nueva' }, {
      contactSearch: () => json({ total: 1, results: [{ id: 'contact-7', name: 'Acme SL', code: 'B123', email: 'a@acme.es' }] }),
    });

    expect($('#contact-selected').hidden).toBe(true);
    expect($('#contact-picker').hidden).toBe(false);
    expect($('#submit-btn').disabled).toBe(true);

    type(dom, $('#contact-search'), 'Acme');
    await vi.waitFor(() => expect($('#contact-results .result-item')).not.toBeNull());
    const [url, init] = fetchImpl.mock.calls.find(([u]) => String(u).includes('/contacts/search'));
    expect(url).toMatch(/\/contacts\/search\?q=Acme$/);
    expect(init.headers).toMatchObject({ Authorization: 'Bearer jwt-1' });
    expect($('#contact-results .result-item').textContent).toContain('B123 · a@acme.es');

    $('#contact-results .result-item').click();
    expect($('#contact-selected-name').textContent).toBe('Acme SL');
    expect($('#contact-picker').hidden).toBe(true);
    expect($('#submit-btn').disabled).toBe(false);
  });

  it('lets the user change the prefilled customer, with empty and retryable error states (AC-7)', async () => {
    let calls = 0;
    const { dom, $ } = await loadForm(undefined, {
      contactSearch: () => {
        calls += 1;
        if (calls === 1) return json({ total: 0, results: [] });
        if (calls === 2) return json({ error: 'Sincronizando datos… inténtalo de nuevo en un momento.' }, 503);
        return json({ total: 1, results: [{ id: 'contact-8', name: 'Otra SA' }] });
      },
    });

    $('#contact-change').click();
    expect($('#contact-picker').hidden).toBe(false);
    // While choosing another customer there is none selected: «Crear» waits.
    expect($('#submit-btn').disabled).toBe(true);

    type(dom, $('#contact-search'), 'Nadie');
    await vi.waitFor(() => expect($('#contact-results').textContent).toContain('No se encontraron clientes.'));

    type(dom, $('#contact-search'), 'Otra');
    await vi.waitFor(() => expect($('#contact-results .retry-btn')).not.toBeNull());
    expect($('#contact-results').textContent).toContain('Sincronizando datos');
    $('#contact-results .retry-btn').click();
    await vi.waitFor(() => expect($('#contact-results .result-item')).not.toBeNull());
    $('#contact-results .result-item').click();

    expect($('#contact-selected-name').textContent).toBe('Otra SA');
    expect($('#submit-btn').disabled).toBe(false);
  });

  it('sends one creation: «Creando...» and disabled, a second click or Enter sends nothing (AC-7)', async () => {
    const pending = deferred();
    const { dom, $, fetchImpl, posted } = await loadForm(undefined, { projectResponses: [() => pending.promise] });

    $('#submit-btn').click();
    expect($('#submit-btn').textContent).toBe('Creando...');
    expect($('#submit-btn').disabled).toBe(true);
    $('#submit-btn').click();
    $('#name').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(projectCalls(fetchImpl)).toHaveLength(1);

    pending.resolve(json(created, 201));
    await vi.waitFor(() => expect(posted.some(({ data }) => data.type === 'holded:project-created')).toBe(true));
    expect(projectCalls(fetchImpl)).toHaveLength(1);
  });

  it('creates through the proxy and hands the project and the button position to the card section (AC-8)', async () => {
    const { dom, $, fetchImpl, posted } = await loadForm({ name: '  Obra Nueva  ', contactId: 'contact-1', contactName: 'Cliente Uno' }, {
      projectResponses: [json(created, 201)],
    });

    // Enter in the name field submits like «Crear».
    $('#name').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => expect(posted.some(({ data }) => data.type === 'holded:project-created')).toBe(true));
    const [url, init] = projectCalls(fetchImpl)[0];
    expect(url).toMatch(/\/v2\/projects\?idempotencyKey=[A-Za-z0-9._:-]+$/);
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer jwt-1', 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({ name: 'Obra Nueva', contactId: 'contact-1' });

    const message = posted.find(({ data }) => data.type === 'holded:project-created');
    expect(message.targetOrigin).toBe(ORIGIN);
    expect(message.data.project).toEqual(created);
    expect(message.data.anchor).toEqual({ x: expect.any(Number), y: expect.any(Number) });
  });

  it('keeps the form and its data on failure and retries with the same key; a change gets a new key (AC-8)', async () => {
    const { dom, $, fetchImpl, posted } = await loadForm(undefined, {
      projectResponses: [
        json({ error: 'Holded could not confirm the project' }, 502),
        json({ error: 'Holded could not confirm the project' }, 502),
        json(created, 201),
      ],
    });

    $('#submit-btn').click();
    await vi.waitFor(() => expect($('#error-msg').hidden).toBe(false));
    expect($('#error-msg').textContent).toBe('Holded could not confirm the project');
    expect($('#submit-btn').textContent).toBe('Crear');
    expect($('#submit-btn').disabled).toBe(false);
    expect($('#name').value).toBe('Obra Nueva');
    expect($('#contact-selected-name').textContent).toBe('Cliente Uno');
    expect(posted.some(({ data }) => data.type === 'holded:project-created')).toBe(false);

    $('#submit-btn').click();
    await vi.waitFor(() => expect(projectCalls(fetchImpl)).toHaveLength(2));
    await vi.waitFor(() => expect($('#submit-btn').disabled).toBe(false));
    const keyOf = (call) => new URL(call[0], 'https://proxy.test').searchParams.get('idempotencyKey');
    const [first, second] = projectCalls(fetchImpl);
    expect(keyOf(second)).toBe(keyOf(first));

    type(dom, $('#name'), 'Obra Nueva 2');
    expect($('#error-msg').hidden).toBe(true);
    $('#submit-btn').click();
    await vi.waitFor(() => expect(projectCalls(fetchImpl)).toHaveLength(3));
    expect(keyOf(projectCalls(fetchImpl)[2])).not.toBe(keyOf(first));
    expect(JSON.parse(projectCalls(fetchImpl)[2][1].body)).toEqual({ name: 'Obra Nueva 2', contactId: 'contact-1' });
  });

  it('gets a new key when the customer changes after a failure (AC-8)', async () => {
    const { dom, $, fetchImpl } = await loadForm(undefined, {
      contactSearch: () => json({ total: 1, results: [{ id: 'contact-8', name: 'Otra SA' }] }),
      projectResponses: [json({ error: 'Error 500' }, 500), json(created, 201)],
    });

    $('#submit-btn').click();
    await vi.waitFor(() => expect($('#error-msg').hidden).toBe(false));

    $('#contact-change').click();
    type(dom, $('#contact-search'), 'Otra');
    await vi.waitFor(() => expect($('#contact-results .result-item')).not.toBeNull());
    $('#contact-results .result-item').click();
    $('#submit-btn').click();

    await vi.waitFor(() => expect(projectCalls(fetchImpl)).toHaveLength(2));
    const keyOf = (call) => new URL(call[0], 'https://proxy.test').searchParams.get('idempotencyKey');
    const [first, second] = projectCalls(fetchImpl);
    expect(keyOf(second)).not.toBe(keyOf(first));
    expect(JSON.parse(second[1].body)).toEqual({ name: 'Obra Nueva', contactId: 'contact-8' });
  });

  it('after a creation, a link error from the card section offers «Reintentar» that hands the same project again without creating (X2, AC-8)', async () => {
    const { dom, $, fetchImpl, posted } = await loadForm(undefined, { projectResponses: [json(created, 201)] });
    const handovers = () => posted.filter(({ data }) => data.type === 'holded:project-created');
    const fromParent = (data, origin = ORIGIN) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data,
      origin,
      source: dom.window,
    }));

    $('#submit-btn').click();
    await vi.waitFor(() => expect(handovers()).toHaveLength(1));
    expect($('#link-retry-btn').hidden).toBe(true);

    // Messages from another origin are ignored.
    fromParent({ type: 'holded:project-link-error', message: 'x' }, 'https://evil.example');
    expect($('#link-retry-btn').hidden).toBe(true);

    fromParent({ type: 'holded:project-link-error', message: 'No se pudo guardar el proyecto creado en la tarjeta.' });
    expect($('#error-msg').hidden).toBe(false);
    expect($('#error-msg').textContent).toBe('No se pudo guardar el proyecto creado en la tarjeta.');
    expect($('#link-retry-btn').hidden).toBe(false);
    expect($('#link-retry-btn').textContent).toBe('Reintentar');
    expect($('#link-retry-btn').disabled).toBe(false);

    // «Crear» never sends again while there is a created project.
    expect($('#submit-btn').hidden || $('#submit-btn').disabled).toBe(true);
    $('#submit-btn').click();
    $('#name').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    $('#link-retry-btn').click();
    expect(handovers()).toHaveLength(2);
    expect(handovers()[1].data.project).toEqual(created);
    expect(handovers()[1].data.anchor).toEqual({ x: expect.any(Number), y: expect.any(Number) });
    expect(handovers()[1].targetOrigin).toBe(ORIGIN);
    expect($('#link-retry-btn').disabled).toBe(true);
    expect($('#error-msg').hidden).toBe(true);

    await new Promise((r) => setTimeout(r, 20));
    expect(projectCalls(fetchImpl)).toHaveLength(1);
  });

  it('follows the Trello light/dark theme like the create-contact form', () => {
    const form = readFileSync(resolve(__dirname, 'popups/create-project.html'), 'utf8');
    expect(form).toMatch(/:root\s*\{[^}]*color-scheme:\s*light dark/);
    expect(form).toMatch(/@media \(prefers-color-scheme: dark\)/);
  });
});
