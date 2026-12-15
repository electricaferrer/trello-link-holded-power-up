// @ts-nocheck
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const POPUP_JWT = 'popup.jwt.sig';

function installPopupDom(markup: string) {
  const dom = new JSDOM(markup, { url: 'https://power-up.test/' });
  const trello = {
    jwt: vi.fn(async () => POPUP_JWT),
    popup: vi.fn(),
    closePopup: vi.fn(),
    get: vi.fn(),
    set: vi.fn(),
    remove: vi.fn(),
    card: vi.fn(),
    getRestApi: () => ({
      isAuthorized: async () => true,
      authorize: async () => undefined,
      getToken: async () => 'trello-token',
    }),
  };

  Object.assign(dom.window, {
    TrelloPowerUp: { iframe: () => trello },
  });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);

  return { dom, trello };
}

describe('popup search behavior', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('does not link a contact when its full detail cannot be loaded', async () => {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        total: 1,
        results: [{ id: 'contact-1', name: 'Cliente Uno' }],
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { code: 'DATA_NOT_READY', message: 'Not ready' },
      }), { status: 503 }));
    vi.stubGlobal('fetch', fetchImpl);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await import('./popups/search-contact');

    const input = dom.window.document.getElementById('search') as HTMLInputElement;
    input.value = 'Cliente';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.result-item')).not.toBeNull();
    });
    (dom.window.document.querySelector('.result-item') as HTMLElement).click();

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.selection-error')?.textContent)
        .toContain('Pulsa de nuevo para reintentar');
    });
    expect(trello.set).not.toHaveBeenCalled();
    expect(trello.closePopup).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // Contact search and contact detail both carry the Trello JWT.
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init.headers).toMatchObject({ Authorization: `Bearer ${POPUP_JWT}` });
    }

    dom.window.close();
  });

  it('opens contact creation inside the card section instead of a popup', async () => {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    trello.set.mockResolvedValue(undefined);

    await import('./popups/search-contact');

    dom.window.document.getElementById('create-contact-btn')!.click();

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(trello.set).toHaveBeenCalledWith('card', 'private', 'holdedCreateContactOpen', true);
    expect(trello.popup).not.toHaveBeenCalled();

    dom.window.close();
  });

  async function searchProjectsFor(query: string, results: unknown[]) {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    trello.set.mockResolvedValue(undefined);
    const open = vi.fn();
    dom.window.open = open;
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ total: results.length, results })));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/search-project');

    const input = dom.window.document.getElementById('search') as HTMLInputElement;
    input.value = query;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalled();
      expect(dom.window.document.querySelector('.loading')).toBeNull();
    });
    return { dom, trello, open };
  }

  it('opens project creation inside the card section with the searched text when nothing matches (AC-6)', async () => {
    const { dom, trello, open } = await searchProjectsFor('  Obra Nueva  ', []);

    const button = dom.window.document.getElementById('create-project-btn') as HTMLButtonElement;
    expect(button.textContent).toBe('+ Crear proyecto nuevo');
    button.click();

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(trello.set).toHaveBeenCalledWith('card', 'private', 'holdedCreateProjectOpen', { name: 'Obra Nueva' });
    expect(open).not.toHaveBeenCalled();
    expect(trello.popup).not.toHaveBeenCalled();

    dom.window.close();
  });

  it('offers project creation with 3 results or fewer, not with more (AC-6)', async () => {
    const project = (n: number) => ({ id: `project-${n}`, name: `Obra ${n}` });

    const few = await searchProjectsFor('Obra', [project(1), project(2), project(3)]);
    const button = few.dom.window.document.getElementById('create-project-btn') as HTMLButtonElement;
    expect(button?.textContent).toBe('+ Crear proyecto nuevo');
    button.click();
    await vi.waitFor(() => expect(few.trello.closePopup).toHaveBeenCalled());
    expect(few.trello.set).toHaveBeenCalledWith('card', 'private', 'holdedCreateProjectOpen', { name: 'Obra' });
    expect(few.open).not.toHaveBeenCalled();
    few.dom.window.close();
    vi.unstubAllGlobals();
    vi.resetModules();

    const many = await searchProjectsFor('Obra', [project(1), project(2), project(3), project(4)]);
    expect(many.dom.window.document.getElementById('create-project-btn')).toBeNull();
    many.dom.window.close();
  });

  it('links the project created in the card section like a project picked from the list (AC-8)', async () => {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    dom.reconfigure({ url: 'https://power-up.test/src/popups/search-project.html?created=1' });
    const stored: Record<string, unknown> = {
      holdedData: { contactId: 'customer-1', contactName: 'Cliente Uno' },
      holdedPendingProject: { id: 'project-9', name: 'Obra Nueva', contactName: 'Cliente Uno', key: 'OBR9' },
    };
    trello.get.mockImplementation(async (_scope, _visibility, key) => stored[key]);
    trello.set.mockImplementation(async (_scope, _visibility, key, value) => { stored[key] = value; });
    trello.remove.mockImplementation(async (_scope, _visibility, key) => { delete stored[key]; });
    trello.card.mockResolvedValue({ id: 'card-1', desc: 'Nota de montaje.' });
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/search-project');

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(trello.set).toHaveBeenCalledWith('card', 'shared', 'holdedData', {
      contactId: 'customer-1',
      contactName: 'Cliente Uno',
      projectId: 'project-9',
      projectName: 'Obra Nueva',
    });
    expect(stored.holdedPendingProject).toBeUndefined();
    // Only the Trello description write: no project search.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toContain('https://api.trello.com/1/cards/card-1');
    const description = JSON.parse(fetchImpl.mock.calls[0][1].body).desc;
    expect(description.startsWith('## Cliente y proyecto\n\n')).toBe(true);
    expect(description).toContain('{{ project: Obra Nueva }}');
    expect(description).toContain('/pedido/nuevo?projectId=project-9&customerId=customer-1');
    expect(description.endsWith('Nota de montaje.')).toBe(true);

    dom.window.close();
  });

  function openCreatedProjectPopup(options: { authorized?: boolean; authorizeError?: Error } = {}) {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    dom.reconfigure({ url: 'https://power-up.test/src/popups/search-project.html?created=1' });
    const stored: Record<string, unknown> = {
      holdedData: { contactId: 'customer-1', contactName: 'Cliente Uno' },
      holdedPendingProject: { id: 'project-9', name: 'Obra Nueva', contactName: 'Cliente Uno', key: 'OBR9' },
    };
    trello.get.mockImplementation(async (_scope, _visibility, key) => stored[key]);
    trello.set.mockImplementation(async (_scope, _visibility, key, value) => { stored[key] = value; });
    trello.remove.mockImplementation(async (_scope, _visibility, key) => { delete stored[key]; });
    trello.card.mockResolvedValue({ id: 'card-1', desc: '' });
    let authorized = options.authorized ?? true;
    const restApi = {
      isAuthorized: vi.fn(async () => authorized),
      authorize: vi.fn(() => {
        if (options.authorizeError) return Promise.reject(options.authorizeError);
        authorized = true;
        return Promise.resolve('trello-token');
      }),
      getToken: vi.fn(async () => (authorized ? 'trello-token' : null)),
    };
    trello.getRestApi = () => restApi;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const button = () => dom.window.document.getElementById('link-project-btn') as HTMLButtonElement | null;
    return { dom, trello, stored, restApi, button };
  }

  it('asks for Trello authorization from a click before linking when the member has no REST token (C1, AC-8)', async () => {
    const { dom, trello, stored, restApi, button } = openCreatedProjectPopup({ authorized: false });
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/search-project');

    await vi.waitFor(() => expect(button()?.textContent).toBe('Autorizar y vincular'));
    expect(dom.window.document.getElementById('results')!.textContent).toContain('Obra Nueva');
    // Nothing is linked or authorized without the member's click.
    expect(restApi.authorize).not.toHaveBeenCalled();
    expect(trello.set).not.toHaveBeenCalled();
    expect(trello.closePopup).not.toHaveBeenCalled();

    button()!.click();
    // authorize() starts inside the click handler, so Trello's popup blocker lets it through.
    expect(restApi.authorize).toHaveBeenCalledWith({ expiration: 'never', scope: 'read,write' });

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(stored.holdedData).toMatchObject({ projectId: 'project-9', projectName: 'Obra Nueva' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).desc).toContain('{{ project: Obra Nueva }}');
    expect(stored.holdedPendingProject).toBeUndefined();
    dom.window.close();
  });

  it('keeps the pending project and the authorization button when the member refuses authorization (C1, AC-8)', async () => {
    const { dom, trello, stored, button } = openCreatedProjectPopup({
      authorized: false,
      authorizeError: new Error('Popup closed'),
    });
    vi.stubGlobal('fetch', vi.fn());

    await import('./popups/search-project');
    await vi.waitFor(() => expect(button()).not.toBeNull());
    button()!.click();

    await vi.waitFor(() => expect(dom.window.document.querySelector('.error')?.textContent).toContain('autorizar'));
    expect(button()?.textContent).toBe('Autorizar y vincular');
    expect(button()?.disabled).toBe(false);
    expect(trello.set).not.toHaveBeenCalled();
    expect(trello.closePopup).not.toHaveBeenCalled();
    expect(stored.holdedPendingProject).toEqual({ id: 'project-9', name: 'Obra Nueva', contactName: 'Cliente Uno', key: 'OBR9' });
    dom.window.close();
  });

  it('keeps the pending project and offers «Reintentar» when Trello rejects the card data, without creating again (C2, AC-8)', async () => {
    const { dom, trello, stored, button } = openCreatedProjectPopup();
    const save = trello.set.getMockImplementation()!;
    trello.set.mockRejectedValueOnce(new Error('Trello no responde')).mockImplementation(save);
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/search-project');

    await vi.waitFor(() => expect(button()?.textContent).toBe('Reintentar'));
    expect(dom.window.document.querySelector('.error')?.textContent).toContain('Trello no responde');
    expect(trello.closePopup).not.toHaveBeenCalled();
    expect(stored.holdedPendingProject).toEqual({ id: 'project-9', name: 'Obra Nueva', contactName: 'Cliente Uno', key: 'OBR9' });
    expect(fetchImpl).not.toHaveBeenCalled();

    button()!.click();
    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(stored.holdedData).toMatchObject({ projectId: 'project-9', projectName: 'Obra Nueva' });
    expect(stored.holdedPendingProject).toBeUndefined();
    // Only the Trello description write: the project is never created again.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toContain('https://api.trello.com/1/cards/card-1');
    dom.window.close();
  });

  it('keeps the pending project and offers «Reintentar» when the description write fails (C2, AC-8)', async () => {
    const { dom, trello, stored, button } = openCreatedProjectPopup();
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 500 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/search-project');

    await vi.waitFor(() => expect(button()?.textContent).toBe('Reintentar'));
    expect(trello.closePopup).not.toHaveBeenCalled();
    expect(stored.holdedPendingProject).toBeDefined();

    button()!.click();
    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).desc).toContain('{{ project: Obra Nueva }}');
    expect(stored.holdedPendingProject).toBeUndefined();
    expect(fetchImpl.mock.calls.every(([url]) => String(url).startsWith('https://api.trello.com/'))).toBe(true);
    dom.window.close();
  });

  it('finishes the description of a pending project the card already has, without creating it again (C2 iter 2, AC-8)', async () => {
    const { dom, trello, stored } = openCreatedProjectPopup();
    // A previous attempt saved the card data and then failed the description write.
    stored.holdedData = { contactId: 'customer-1', contactName: 'Cliente Uno', projectId: 'project-9', projectName: 'Obra Nueva' };
    trello.card.mockResolvedValue({ id: 'card-1', desc: 'Nota original' });
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/search-project');

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toContain('https://api.trello.com/1/cards/card-1');
    const description = JSON.parse(fetchImpl.mock.calls[0][1].body).desc;
    expect(description).toContain('{{ project: Obra Nueva }}');
    expect(description.endsWith('Nota original')).toBe(true);
    expect(stored.holdedPendingProject).toBeUndefined();
    dom.window.close();
  });

  it('falls back to the project search when no created project is pending (AC-8)', async () => {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    dom.reconfigure({ url: 'https://power-up.test/src/popups/search-project.html?created=1' });
    trello.get.mockResolvedValue(undefined);

    await import('./popups/search-project');

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.empty')?.textContent).toBe('Busca un proyecto por nombre');
    });
    expect(dom.window.document.getElementById('create-project-btn')?.textContent).toBe('+ Crear proyecto nuevo');
    expect(trello.set).not.toHaveBeenCalled();
    expect(trello.closePopup).not.toHaveBeenCalled();

    dom.window.close();
  });

  it('offers project creation with an empty search, like contacts, without calling the proxy (AC-1)', async () => {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    trello.set.mockResolvedValue(undefined);
    const open = vi.fn();
    dom.window.open = open;
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/search-project');

    const document = dom.window.document;
    expect(document.querySelector('#results .empty')?.textContent).toBe('Busca un proyecto por nombre');
    const button = document.getElementById('create-project-btn') as HTMLButtonElement;
    expect(button?.textContent).toBe('+ Crear proyecto nuevo');
    button.click();

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(trello.set).toHaveBeenCalledWith('card', 'private', 'holdedCreateProjectOpen', { name: '' });
    expect(trello.popup).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    dom.window.close();
  });

  it('shows the empty state with project creation again when the search is cleared, without a new search (AC-2)', async () => {
    const { dom, trello } = await searchProjectsFor('Obra', [{ id: 'project-1', name: 'Obra 1' }]);
    const document = dom.window.document;
    const fetchImpl = globalThis.fetch as ReturnType<typeof vi.fn>;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.result-item')).not.toBeNull();

    const input = document.getElementById('search') as HTMLInputElement;
    input.value = '   ';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      expect(document.querySelector('#results .empty')?.textContent).toBe('Busca un proyecto por nombre');
    });
    expect(document.querySelector('.result-item')).toBeNull();
    const button = document.getElementById('create-project-btn') as HTMLButtonElement;
    expect(button?.textContent).toBe('+ Crear proyecto nuevo');
    expect(document.querySelectorAll('#create-project-btn')).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    button.click();
    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(trello.set).toHaveBeenCalledWith('card', 'private', 'holdedCreateProjectOpen', { name: '' });

    dom.window.close();
  });

  it('never offers project creation while a created project is being linked (AC-4)', async () => {
    for (const authorized of [true, false]) {
      const { dom, trello, button } = openCreatedProjectPopup({ authorized });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })));
      const document = dom.window.document;
      const added: string[] = [];
      const collect = (records: MutationRecord[]) => {
        for (const record of records) {
          record.addedNodes.forEach((node) => {
            if (node.nodeType === 1) added.push((node as HTMLElement).id);
          });
        }
      };
      const observer = new dom.window.MutationObserver(collect);
      observer.observe(document.getElementById('results')!, { childList: true, subtree: true });

      await import('./popups/search-project');
      // Right after the module loads, before the pending project is read.
      expect(document.getElementById('create-project-btn')).toBeNull();

      if (authorized) {
        await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
      } else {
        await vi.waitFor(() => expect(button()?.textContent).toBe('Autorizar y vincular'));
        button()!.click();
        await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
      }
      collect(observer.takeRecords());
      expect(added).not.toContain('create-project-btn');
      expect(trello.set).not.toHaveBeenCalledWith('card', 'private', 'holdedCreateProjectOpen', expect.anything());

      dom.window.close();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      vi.resetModules();
    }
  });

  it('does not offer project creation from the search while a created project waits to be linked (AC-4)', async () => {
    const { dom, trello, button } = openCreatedProjectPopup({ authorized: false });
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      total: 1,
      results: [{ id: 'project-1', name: 'Obra 1' }],
    })));
    vi.stubGlobal('fetch', fetchImpl);
    const document = dom.window.document;

    await import('./popups/search-project');
    await vi.waitFor(() => expect(button()?.textContent).toBe('Autorizar y vincular'));

    const input = document.getElementById('search') as HTMLInputElement;
    input.value = 'Obra';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector('.result-item')).not.toBeNull());
    expect(document.getElementById('create-project-btn')).toBeNull();

    input.value = '';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.querySelector('#results .empty')?.textContent).toBe('Busca un proyecto por nombre');
    });
    expect(document.getElementById('create-project-btn')).toBeNull();
    expect(trello.set).not.toHaveBeenCalled();

    dom.window.close();
  });

  async function openCreatedProjectPopupWithSlowRead() {
    const popup = openCreatedProjectPopup();
    const { dom, trello, stored } = popup;
    let resolveRead!: (value: unknown) => void;
    const read = new Promise((resolve) => { resolveRead = resolve; });
    trello.get.mockImplementation(async (_scope, _visibility, key) => (
      key === 'holdedPendingProject' ? read : stored[key]
    ));
    const fetchImpl = vi.fn(async (url: string) => (String(url).startsWith('https://api.trello.com/')
      ? new Response('{}', { status: 200 })
      : new Response(JSON.stringify({ total: 1, results: [{ id: 'project-1', name: 'Obra 1' }] }))));
    vi.stubGlobal('fetch', fetchImpl);
    const document = dom.window.document;
    const added: string[] = [];
    const observer = new dom.window.MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach((node) => {
          if (node.nodeType === 1) added.push((node as HTMLElement).id);
        });
      }
    });
    observer.observe(document.getElementById('results')!, { childList: true, subtree: true });
    const offeredCreation = () => {
      observer.takeRecords().forEach((record) => record.addedNodes.forEach((node) => {
        if (node.nodeType === 1) added.push((node as HTMLElement).id);
      }));
      return added.includes('create-project-btn');
    };
    const input = document.getElementById('search') as HTMLInputElement;
    const type = async (value: string) => {
      input.value = value;
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      // Past the 300 ms search debounce, with the pending project still unread.
      await new Promise((resolve) => setTimeout(resolve, 400));
    };

    await import('./popups/search-project');
    return { ...popup, document, fetchImpl, resolveRead, offeredCreation, type };
  }

  it('does not offer project creation from the search before the pending project is read (C1, AC-4)', async () => {
    for (const [first, second] of [['   ', null], ['Obra', '']]) {
      const { dom, trello, document, resolveRead, offeredCreation, type } = await openCreatedProjectPopupWithSlowRead();

      await type(first);
      if (second !== null) await type(second);
      expect(document.getElementById('create-project-btn')).toBeNull();
      expect(offeredCreation()).toBe(false);

      resolveRead({ id: 'project-9', name: 'Obra Nueva', contactName: 'Cliente Uno', key: 'OBR9' });
      await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
      expect(offeredCreation()).toBe(false);
      expect(trello.set).not.toHaveBeenCalledWith('card', 'private', 'holdedCreateProjectOpen', expect.anything());

      dom.window.close();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      vi.resetModules();
    }
  });

  it('offers project creation once the read confirms no pending project, keeping what was typed (C1, AC-4)', async () => {
    const cleared = await openCreatedProjectPopupWithSlowRead();
    await cleared.type('Obra');
    await cleared.type('   ');
    expect(cleared.offeredCreation()).toBe(false);
    cleared.resolveRead(undefined);
    await vi.waitFor(() => {
      expect(cleared.document.querySelector('#results .empty')?.textContent).toBe('Busca un proyecto por nombre');
      expect(cleared.document.getElementById('create-project-btn')?.textContent).toBe('+ Crear proyecto nuevo');
    });
    cleared.document.getElementById('create-project-btn')!.click();
    await vi.waitFor(() => expect(cleared.trello.closePopup).toHaveBeenCalled());
    expect(cleared.trello.set).toHaveBeenCalledWith('card', 'private', 'holdedCreateProjectOpen', { name: '' });
    cleared.dom.window.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();

    const typed = await openCreatedProjectPopupWithSlowRead();
    await typed.type('Obra');
    expect(typed.document.querySelector('.result-item')).not.toBeNull();
    expect(typed.offeredCreation()).toBe(false);
    typed.resolveRead(undefined);
    await vi.waitFor(() => {
      expect(typed.document.querySelector('.result-item')).not.toBeNull();
      expect(typed.document.getElementById('create-project-btn')).not.toBeNull();
    });
    typed.document.getElementById('create-project-btn')!.click();
    await vi.waitFor(() => expect(typed.trello.closePopup).toHaveBeenCalled());
    expect(typed.trello.set).toHaveBeenCalledWith('card', 'private', 'holdedCreateProjectOpen', { name: 'Obra' });
    typed.dom.window.close();
  });

  it('keeps project creation hidden when the pending project cannot be read (C1, AC-4)', async () => {
    const { dom, trello, stored } = openCreatedProjectPopup();
    trello.get.mockImplementation(async (_scope, _visibility, key) => {
      if (key === 'holdedPendingProject') throw new Error('Trello no responde');
      return stored[key];
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ total: 0, results: [] }))));
    const document = dom.window.document;

    await import('./popups/search-project');
    await vi.waitFor(() => expect(document.querySelector('.error')?.textContent).toContain('Trello no responde'));

    const input = document.getElementById('search') as HTMLInputElement;
    input.value = '';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.querySelector('#results .empty')?.textContent).toBe('Busca un proyecto por nombre');
    });
    expect(document.getElementById('create-project-btn')).toBeNull();

    dom.window.close();
  });

  it('forwards the contact click event when opening the address-selection popup', async () => {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    trello.card.mockResolvedValue({ id: 'card-1' });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        total: 1,
        results: [{ id: 'contact-1', name: 'Cliente Uno' }],
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'contact-1',
        name: 'Cliente Uno',
        billAddress: {
          address: 'C/ Major 1',
          city: 'Palma',
          postalCode: '07001',
          province: 'Illes Balears',
          country: 'España',
        },
        shippingAddresses: [{
          name: 'Obra Norte',
          address: 'C/ Nord 2',
          city: 'Palma',
          postalCode: '07002',
          province: 'Illes Balears',
          country: 'España',
        }],
      }))));

    await import('./popups/search-contact');

    const input = dom.window.document.getElementById('search') as HTMLInputElement;
    input.value = 'Cliente';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.result-item')).not.toBeNull();
    });
    const clickEvent = new dom.window.MouseEvent('click', { bubbles: true });
    dom.window.document.querySelector('.result-item')!.dispatchEvent(clickEvent);

    await vi.waitFor(() => {
      expect(trello.popup).toHaveBeenCalledWith({
        title: 'Seleccionar dirección',
        url: './select-address.html',
        height: 300,
        mouseEvent: clickEvent,
      });
    });

    dom.window.close();
  });

  it('opens address selection when the contact only has its billing address', async () => {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    trello.card.mockResolvedValue({ id: 'card-1' });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        total: 1,
        results: [{ id: 'contact-1', name: 'Cliente Uno' }],
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'contact-1',
        name: 'Cliente Uno',
        billAddress: {
          address: 'C/ Major 1',
          city: 'Palma',
          postalCode: '07001',
          province: 'Illes Balears',
          country: 'España',
        },
        shippingAddresses: [],
      }))));

    await import('./popups/search-contact');

    const input = dom.window.document.getElementById('search') as HTMLInputElement;
    input.value = 'Cliente';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.result-item')).not.toBeNull();
    });
    const clickEvent = new dom.window.MouseEvent('click', { bubbles: true });
    dom.window.document.querySelector('.result-item')!.dispatchEvent(clickEvent);

    await vi.waitFor(() => {
      expect(trello.popup).toHaveBeenCalledWith({
        title: 'Seleccionar dirección',
        url: './select-address.html',
        height: 300,
        mouseEvent: clickEvent,
      });
    });
    expect(trello.closePopup).not.toHaveBeenCalled();
    expect(JSON.parse(dom.window.localStorage.getItem('holdedPendingContact:card-1'))).toEqual({
      contactId: 'contact-1',
      contactName: 'Cliente Uno',
      billAddress: {
        address: 'C/ Major 1',
        city: 'Palma',
        postalCode: '07001',
        province: 'Illes Balears',
        country: 'España',
      },
      shippingAddresses: [],
    });

    dom.window.close();
  });

  it('opens address selection after creating a contact', async () => {
    const { dom, trello } = installPopupDom(`
      <div id="form">
        <input id="name" />
        <input id="code" />
        <input id="address" />
        <input id="city" />
        <input id="postalCode" />
        <input id="province" />
        <input id="country" />
        <input id="email" />
        <input id="phone" />
        <div id="type-toggle">
          <button type="button" data-value="empresa">Empresa</button>
          <button type="button" data-value="persona">Persona</button>
        </div>
        <button type="button" id="submit-btn">Crear contacto</button>
        <div id="code-duplicate-msg"></div>
        <div id="error-msg"></div>
      </div>
    `);
    trello.card.mockResolvedValue({ id: 'card-1', desc: '' });
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'contact-1',
    })));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/create-contact');

    const values = {
      name: 'Cliente Uno',
      code: 'B12345678',
      address: 'C/ Major 1',
      city: 'Palma',
      postalCode: '07001',
      province: 'Illes Balears',
      country: 'España',
      email: 'cliente@example.com',
    };
    for (const [id, value] of Object.entries(values)) {
      (dom.window.document.getElementById(id) as HTMLInputElement).value = value;
    }
    dom.window.document.querySelector<HTMLButtonElement>('[data-value="empresa"]')!.click();

    const submit = dom.window.document.getElementById('submit-btn') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    const clickEvent = new dom.window.MouseEvent('click', { bubbles: true });
    submit.dispatchEvent(clickEvent);

    await vi.waitFor(() => {
      expect(trello.popup).toHaveBeenCalledWith({
        title: 'Seleccionar dirección',
        url: './select-address.html',
        height: 300,
        mouseEvent: clickEvent,
      });
    });
    expect(trello.closePopup).not.toHaveBeenCalled();
    const createCall = fetchImpl.mock.calls.find(([url]) => String(url).includes('/v2/contacts?idempotencyKey='));
    expect(createCall[1].headers).toMatchObject({ Authorization: `Bearer ${POPUP_JWT}` });
    expect(JSON.parse(dom.window.localStorage.getItem('holdedPendingContact:card-1'))).toEqual({
      contactId: 'contact-1',
      contactName: 'Cliente Uno',
      email: 'cliente@example.com',
      billAddress: {
        address: 'C/ Major 1',
        city: 'Palma',
        postalCode: '07001',
        province: 'Illes Balears',
        country: 'España',
      },
      shippingAddresses: [],
    });

    dom.window.close();
  });

  it('hands the created contact to the card section when embedded', async () => {
    const { dom, trello } = installPopupDom(`
      <div id="form">
        <input id="name" />
        <input id="code" />
        <input id="address" />
        <input id="city" />
        <input id="postalCode" />
        <input id="province" />
        <input id="country" />
        <input id="email" />
        <input id="phone" />
        <div id="type-toggle">
          <button type="button" data-value="empresa">Empresa</button>
          <button type="button" data-value="persona">Persona</button>
        </div>
        <button type="button" id="submit-btn">Crear contacto</button>
        <div id="code-duplicate-msg"></div>
        <div id="error-msg"></div>
      </div>
    `);
    dom.reconfigure({ url: 'https://power-up.test/create-contact.html?embedded=1' });
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage').mockImplementation(() => undefined);
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 'contact-1',
    })));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/create-contact');
    // The card section hands its Trello JWT to the embedded form.
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'ef-proxy-jwt', jwt: 'parent.jwt.sig' },
      origin: 'https://power-up.test',
      source: dom.window.parent,
    }));

    const values = {
      name: 'Cliente Uno',
      code: 'B12345678',
      address: 'C/ Major 1',
      city: 'Palma',
      postalCode: '07001',
      province: 'Illes Balears',
      country: 'España',
      email: 'cliente@example.com',
    };
    for (const [id, value] of Object.entries(values)) {
      (dom.window.document.getElementById(id) as HTMLInputElement).value = value;
    }
    dom.window.document.querySelector<HTMLButtonElement>('[data-value="empresa"]')!.click();

    const submit = dom.window.document.getElementById('submit-btn') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    const clickEvent = new dom.window.MouseEvent('click', { bubbles: true });
    submit.dispatchEvent(clickEvent);

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'holded:contact-created' }),
      'https://power-up.test',
    ));
    expect(fetchImpl.mock.calls[0][0]).toContain('/v2/contacts?idempotencyKey=');
    expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer parent.jwt.sig' });
    expect(trello.jwt).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledWith({
      type: 'holded:contact-created',
      anchor: { x: expect.any(Number), y: expect.any(Number) },
      pending: {
        contactId: 'contact-1',
        contactName: 'Cliente Uno',
        email: 'cliente@example.com',
        billAddress: {
          address: 'C/ Major 1',
          city: 'Palma',
          postalCode: '07001',
          province: 'Illes Balears',
          country: 'España',
        },
        shippingAddresses: [],
      },
    }, 'https://power-up.test');
    expect(trello.popup).not.toHaveBeenCalled();
    expect(trello.set).not.toHaveBeenCalled();

    dom.window.close();
  });
  it('keeps the embedded submit waiting, without calling the proxy, until the card section sends a JWT', async () => {
    const { dom } = installPopupDom(`
      <div id="form">
        <input id="name" />
        <input id="code" />
        <input id="address" />
        <input id="city" />
        <input id="postalCode" />
        <input id="province" />
        <input id="country" />
        <input id="email" />
        <input id="phone" />
        <div id="type-toggle">
          <button type="button" data-value="empresa">Empresa</button>
          <button type="button" data-value="persona">Persona</button>
        </div>
        <button type="button" id="submit-btn">Crear contacto</button>
        <div id="code-duplicate-msg"></div>
        <div id="error-msg"></div>
      </div>
    `);
    dom.reconfigure({ url: 'https://power-up.test/create-contact.html?embedded=1' });
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage').mockImplementation(() => undefined);
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'contact-1' })));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/create-contact');

    for (const [id, value] of Object.entries({
      name: 'Cliente Uno',
      code: 'B12345678',
      address: 'C/ Major 1',
      city: 'Palma',
      postalCode: '07001',
      province: 'Illes Balears',
      country: 'España',
      email: 'cliente@example.com',
    })) {
      (dom.window.document.getElementById(id) as HTMLInputElement).value = value;
    }
    dom.window.document.querySelector<HTMLButtonElement>('[data-value="empresa"]')!.click();
    dom.window.document.getElementById('submit-btn')!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

    // It asks the card section for a JWT and waits.
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: 'ef-proxy-jwt-request' }, 'https://power-up.test'));
    // A JWT from another origin is ignored.
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'ef-proxy-jwt', jwt: 'foreign.jwt.sig' },
      origin: 'https://example.com',
      source: dom.window.parent,
    }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchImpl).not.toHaveBeenCalled();

    dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data: { type: 'ef-proxy-jwt', jwt: 'parent.jwt.sig' },
      origin: 'https://power-up.test',
      source: dom.window.parent,
    }));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer parent.jwt.sig' });

    dom.window.close();
  });

  it('lets the embedded form retry, keeping its data, when the card section cannot get a JWT', async () => {
    const { dom } = installPopupDom(`
      <div id="form">
        <input id="name" />
        <input id="code" />
        <input id="address" />
        <input id="city" />
        <input id="postalCode" />
        <input id="province" />
        <input id="country" />
        <input id="email" />
        <input id="phone" />
        <div id="type-toggle">
          <button type="button" data-value="empresa">Empresa</button>
          <button type="button" data-value="persona">Persona</button>
        </div>
        <button type="button" id="submit-btn">Crear contacto</button>
        <div id="code-duplicate-msg"></div>
        <div id="error-msg"></div>
      </div>
    `);
    dom.reconfigure({ url: 'https://power-up.test/create-contact.html?embedded=1' });
    const postMessage = vi.spyOn(dom.window.parent, 'postMessage').mockImplementation(() => undefined);
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'contact-1' })));
    vi.stubGlobal('fetch', fetchImpl);
    const fromParent = (data) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
      data,
      origin: 'https://power-up.test',
      source: dom.window.parent,
    }));

    await import('./popups/create-contact');
    fromParent({ type: 'ef-proxy-jwt', jwt: 'stale.jwt.sig' });

    const values = {
      name: 'Cliente Uno',
      code: 'B12345678',
      address: 'C/ Major 1',
      city: 'Palma',
      postalCode: '07001',
      province: 'Illes Balears',
      country: 'España',
      email: 'cliente@example.com',
    };
    for (const [id, value] of Object.entries(values)) {
      (dom.window.document.getElementById(id) as HTMLInputElement).value = value;
    }
    dom.window.document.querySelector<HTMLButtonElement>('[data-value="empresa"]')!.click();
    const submit = dom.window.document.getElementById('submit-btn') as HTMLButtonElement;
    submit.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

    // The proxy rejects the JWT; the form asks the card section, whose t.jwt() fails.
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: 'ef-proxy-jwt-request' }, 'https://power-up.test'));
    expect(submit.textContent).toBe('Creando...');
    fromParent({ type: 'ef-proxy-jwt-error' });

    await vi.waitFor(() => expect(submit.disabled).toBe(false));
    expect(submit.textContent).toBe('Crear contacto');
    const error = dom.window.document.getElementById('error-msg')!;
    expect(error.style.display).toBe('block');
    expect(error.textContent).toContain('No se pudo obtener la sesión de Trello');
    for (const [id, value] of Object.entries(values)) {
      expect((dom.window.document.getElementById(id) as HTMLInputElement).value).toBe(value);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Retrying asks again; with a JWT from the card section the contact is created.
    postMessage.mockClear();
    submit.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: 'ef-proxy-jwt-request' }, 'https://power-up.test'));
    fromParent({ type: 'ef-proxy-jwt', jwt: 'fresh.jwt.sig' });

    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'holded:contact-created' }),
      'https://power-up.test',
    ));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][1].headers).toMatchObject({ Authorization: 'Bearer fresh.jwt.sig' });
    // Same submission, same idempotency key: a retry cannot create the contact twice.
    expect(fetchImpl.mock.calls[1][0]).toBe(fetchImpl.mock.calls[0][0]);

    dom.window.close();
  });

  it('shows both the linked client and project code in project results', async () => {
    const { dom } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      total: 1,
      results: [{
        id: 'project-1',
        name: 'Obra Norte',
        contactName: 'Cliente Uno',
        key: 'AUT3',
      }],
    }))));

    await import('./popups/search-project');

    const input = dom.window.document.getElementById('search') as HTMLInputElement;
    input.value = 'Obra';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.result-status')?.textContent)
        .toBe('Cliente Uno · AUT3');
    });

    dom.window.close();
  });

  it('adds the mobile creation links after linking a project to a customer', async () => {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    trello.get.mockResolvedValue({
      contactId: 'customer-1',
      contactName: 'Cliente Uno',
    });
    trello.card.mockResolvedValue({ id: 'card-1', desc: 'Nota de montaje.' });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        total: 1,
        results: [{ id: 'project-1', name: 'Obra Norte' }],
      })))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/search-project');

    const input = dom.window.document.getElementById('search') as HTMLInputElement;
    input.value = 'Obra';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.result-item')).not.toBeNull();
    });
    (dom.window.document.querySelector('.result-item') as HTMLElement).click();

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(fetchImpl.mock.calls[0][0]).toContain('/projects/search?q=Obra');
    expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ Authorization: `Bearer ${POPUP_JWT}` });
    const description = JSON.parse(fetchImpl.mock.calls[1][1].body).desc;
    expect(description).toContain(
      '/albaran-trabajo/nuevo?projectId=project-1&customerId=customer-1'
    );
    expect(description).toContain(
      '/albaran-trabajo-extra/nuevo?projectId=project-1&customerId=customer-1'
    );
    expect(description).toContain(
      '/pedido/nuevo?projectId=project-1&customerId=customer-1'
    );
    expect(description.startsWith('## Cliente y proyecto\n\n')).toBe(true);
    expect(description.endsWith('Nota de montaje.')).toBe(true);

    dom.window.close();
  });
});

describe('search results render CRM data as text (AC-13)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  const HOSTILE_NAME = `Cliente <img src=x onerror="window.__xss = 1"> "Uno" 'Dos'`;

  function expectNoInjectedMarkup(results: Element) {
    expect(results.querySelectorAll('img, svg, script, iframe, b')).toHaveLength(0);
    for (const element of results.querySelectorAll('*')) {
      for (const attribute of element.getAttributeNames()) {
        expect(attribute.startsWith('on'), `${element.tagName} ${attribute}`).toBe(false);
      }
    }
  }

  async function search(dom: JSDOM, query: string) {
    const input = dom.window.document.getElementById('search') as HTMLInputElement;
    input.value = query;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.result-item')).not.toBeNull();
    });
  }

  it('shows contact names, NIF and email with HTML and quotes as literal text and links the original contact', async () => {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    trello.card.mockResolvedValue({ id: 'card-1' });
    const contact = {
      id: `contact-"1"' <b>x</b>`,
      name: HOSTILE_NAME,
      code: `B1<img src=x onerror=alert(1)>"'`,
      email: `a"b'<svg onload=alert(1)>@example.com`,
      phone: `<script>window.__xss = 2</script>`,
    };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ total: 1, results: [contact] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...contact, billAddress: { address: 'C/ Major 1', city: 'Palma' } })));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/search-contact');
    await search(dom, 'Cliente');

    const results = dom.window.document.getElementById('results')!;
    expectNoInjectedMarkup(results);
    expect(results.querySelectorAll('.result-item')).toHaveLength(1);
    expect(results.querySelector('.result-name')!.textContent).toBe(HOSTILE_NAME);
    expect(results.querySelector('.result-email')!.textContent).toBe(`${contact.code} · ${contact.email}`);
    expect((dom.window as any).__xss).toBeUndefined();

    (results.querySelector('.result-item') as HTMLElement).click();
    await vi.waitFor(() => expect(trello.popup).toHaveBeenCalled());

    // The selection uses the original contact: its exact id and name.
    expect(fetchImpl.mock.calls[1][0]).toMatch(new RegExp(`/v2/contacts/${encodeURIComponent(contact.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
    const [, , , stored] = trello.set.mock.calls.find(([, , key]) => key === 'holdedPendingContact');
    const pending = JSON.parse(dom.window.localStorage.getItem(stored.localStorageKey)!);
    expect(pending).toMatchObject({ contactId: contact.id, contactName: HOSTILE_NAME });

    dom.window.close();
  });

  it('shows project names, client and code with HTML and quotes as literal text and links the original project', async () => {
    const { dom, trello } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    trello.get.mockResolvedValue({});
    trello.card.mockResolvedValue({ id: 'card-1', desc: '' });
    const project = {
      id: `project-"1"' <b>x</b>`,
      name: `Obra <img src=x onerror="window.__xss = 1"> "Norte" 'Sur'`,
      contactName: `Cliente <svg onload=alert(1)>"'`,
      key: `<b>AUT3</b>"`,
    };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ total: 1, results: [project] })))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/search-project');
    await search(dom, 'Obra');

    const results = dom.window.document.getElementById('results')!;
    expectNoInjectedMarkup(results);
    expect(results.querySelectorAll('.result-item')).toHaveLength(1);
    expect(results.querySelector('.result-name')!.textContent).toBe(project.name);
    expect(results.querySelector('.result-status')!.textContent).toBe(`${project.contactName} · ${project.key}`);
    expect((dom.window as any).__xss).toBeUndefined();

    (results.querySelector('.result-item') as HTMLElement).click();
    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());

    // The selection uses the original project: its exact id and name.
    expect(trello.set).toHaveBeenCalledWith('card', 'shared', 'holdedData', expect.objectContaining({
      projectId: project.id,
      projectName: project.name,
    }));

    dom.window.close();
  });

  it('shows a search error message as text', async () => {
    const { dom } = installPopupDom(`
      <input id="search" />
      <div id="results"></div>
    `);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: '<img src=x onerror=alert(1)>',
    }), { status: 502 })));

    await import('./popups/search-project');
    const input = dom.window.document.getElementById('search') as HTMLInputElement;
    input.value = 'Obra';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(dom.window.document.querySelector('.error')).not.toBeNull());

    expectNoInjectedMarkup(dom.window.document.getElementById('results')!);
    expect(dom.window.document.querySelector('.error')!.textContent).toBe('Error: <img src=x onerror=alert(1)>');

    dom.window.close();
  });
});

describe('address selection behavior', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('offers address creation without rendering an empty billing address', async () => {
    const { dom, trello } = installPopupDom('<div id="addresses"></div>');
    trello.get.mockResolvedValue({
      contactId: 'contact-1',
      contactName: 'Cliente Uno',
      billAddress: {
        address: '',
        city: '',
        postalCode: '',
        province: '',
      },
      shippingAddresses: [],
    });

    await import('./popups/select-address');

    await vi.waitFor(() => {
      expect(dom.window.document.getElementById('create-addr-btn')).not.toBeNull();
    });
    expect(dom.window.document.querySelector('.address-item')).toBeNull();
    expect(dom.window.document.getElementById('create-addr-btn')?.textContent)
      .toContain('Nueva dirección de envío');

    dom.window.close();
  });

  it('labels a shipping address by street and city when its reference is empty', async () => {
    const { dom, trello } = installPopupDom('<div id="addresses"></div>');
    trello.get.mockResolvedValue({
      contactId: 'contact-1',
      contactName: 'Cliente Uno',
      billAddress: {
        address: '',
        city: '',
        postalCode: '',
        province: '',
      },
      shippingAddresses: [{
        name: '',
        address: 'C/ Nord 2',
        city: 'Palma',
        postalCode: '07002',
        province: 'Illes Balears',
        country: 'España',
      }],
    });

    await import('./popups/select-address');

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.address-item')).not.toBeNull();
    });
    expect(dom.window.document.querySelector('.address-name')?.textContent)
      .toBe('C/ Nord 2, Palma');
    expect(dom.window.document.querySelector('.address-detail')?.textContent)
      .toBe('C/ Nord 2, 07002 Palma, Illes Balears');

    dom.window.close();
  });

  it('labels an unnamed shipping address by city when its address is a maps URL', async () => {
    const { dom, trello } = installPopupDom('<div id="addresses"></div>');
    trello.get.mockResolvedValue({
      contactId: 'contact-1',
      contactName: 'Cliente Uno',
      billAddress: { address: '', city: '', postalCode: '', province: '' },
      shippingAddresses: [{
        name: '',
        address: 'https://maps.app.goo.gl/uukbAwPsPKZh5bYm7',
        city: 'Muro',
        postalCode: '07440',
        province: 'Illes Balears',
        country: 'España',
      }],
    });

    await import('./popups/select-address');

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.address-item')).not.toBeNull();
    });
    expect(dom.window.document.querySelector('.address-name')?.textContent).toBe('Muro');

    dom.window.close();
  });

  it('renders CRM address fields as text instead of HTML', async () => {
    const { dom, trello } = installPopupDom('<div id="addresses"></div>');
    const unsafeName = '<img src=x onerror="alert(1)">Obra</img>';
    const unsafeAddress = '<strong>Calle Norte 2</strong>';
    trello.get.mockResolvedValue({
      contactId: 'contact-1',
      contactName: 'Cliente Uno',
      billAddress: {
        address: '',
        city: '',
        postalCode: '',
        province: '',
      },
      shippingAddresses: [{
        name: unsafeName,
        address: unsafeAddress,
        city: 'Palma',
        postalCode: '07002',
        province: 'Illes Balears',
        country: 'España',
      }],
    });

    await import('./popups/select-address');

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.address-item')).not.toBeNull();
    });
    expect(dom.window.document.querySelector('.address-name img')).toBeNull();
    expect(dom.window.document.querySelector('.address-name')?.textContent).toBe(unsafeName);
    expect(dom.window.document.querySelector('.address-detail strong')).toBeNull();
    expect(dom.window.document.querySelector('.address-detail')?.textContent)
      .toContain(unsafeAddress);

    dom.window.close();
  });

  it('adds the mobile creation links after linking a customer to a project', async () => {
    const { dom, trello } = installPopupDom('<div id="addresses"></div>');
    const pending = {
      contactId: 'customer-1',
      contactName: 'Cliente Uno',
      email: 'cliente@example.com',
      phone: '971 123 456',
      billAddress: {
        address: 'C/ Major 1',
        city: 'Palma',
        postalCode: '07001',
        province: 'Illes Balears',
        country: 'España',
      },
      shippingAddresses: [],
    };
    trello.get
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({
        projectId: 'project-1',
        projectName: 'Obra Norte',
      })
      .mockResolvedValueOnce(pending);
    trello.card.mockResolvedValue({ id: 'card-1', desc: 'Nota de montaje.' });
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/select-address');

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.address-item')).not.toBeNull();
    });
    expect(dom.window.document.querySelector('.address-detail')?.textContent)
      .toBe('C/ Major 1, 07001 Palma, Illes Balears');
    (dom.window.document.querySelector('.address-item') as HTMLElement).click();

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    const description = JSON.parse(fetchImpl.mock.calls[0][1].body).desc;
    expect(description).toContain(
      '/albaran-trabajo/nuevo?projectId=project-1&customerId=customer-1'
    );
    expect(description).toContain(
      '**Dirección:** [C/ Major 1, 07001 Palma, Illes Balears, España ↗](https://www.google.com/maps/search/?api=1&query=C%2F%20Major%201%2C%2007001%20Palma%2C%20Illes%20Balears%2C%20Espa%C3%B1a)'
    );
    expect(description).toContain('**Teléfono:** [971 123 456 ↗](tel:971123456)');
    expect(description).toContain('**Email:** [cliente@example.com ↗](mailto:cliente%40example.com)');
    expect(description).toContain('{{ contact: Cliente Uno | C/ Major 1, Palma }}');
    expect(description.startsWith('## Cliente y proyecto\n\n')).toBe(true);
    expect(description.endsWith('Nota de montaje.')).toBe(true);
    const saved = trello.set.mock.calls.find((call) => call[2] === 'holdedData')?.[3];
    expect(saved.addressMapQuery).toBe('C/ Major 1, 07001 Palma, Illes Balears, España');

    dom.window.close();
  });

  it('uses the full shipping address for Maps instead of its short reference', async () => {
    const { dom, trello } = installPopupDom('<div id="addresses"></div>');
    const pending = {
      contactId: 'customer-1',
      contactName: 'Cliente Uno',
      billAddress: { address: '', city: '', postalCode: '', province: '' },
      shippingAddresses: [{
        name: 'Obra Norte',
        address: 'Rua Norte 2',
        city: 'Porto',
        postalCode: '4000-001',
        province: 'Porto',
        country: 'Portugal',
      }],
    };
    trello.get
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(pending);
    trello.card.mockResolvedValue({ id: 'card-1', desc: '' });
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/select-address');

    await vi.waitFor(() => {
      expect(dom.window.document.querySelector('.address-item')).not.toBeNull();
    });
    (dom.window.document.querySelector('.address-item') as HTMLElement).click();

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    const description = JSON.parse(fetchImpl.mock.calls[0][1].body).desc;
    expect(description).toContain(
      'query=Rua%20Norte%202%2C%204000-001%20Porto%2C%20Porto%2C%20Portugal'
    );
    expect(description).toContain('{{ contact: Cliente Uno | Obra Norte }}');
    const saved = trello.set.mock.calls.find((call) => call[2] === 'holdedData')?.[3];
    expect(saved.addressMapQuery).toBe('Rua Norte 2, 4000-001 Porto, Porto, Portugal');

    dom.window.close();
  });

  it('adds the newly created shipping address as a Google Maps link', async () => {
    const { dom, trello } = installPopupDom('<div id="addresses"></div>');
    const pending = {
      contactId: 'customer-1',
      contactName: 'Cliente Uno',
      billAddress: { address: '', city: '', postalCode: '', province: '' },
      shippingAddresses: [],
    };
    trello.get
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(pending);
    trello.card.mockResolvedValue({ id: 'card-1', desc: '' });
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/select-address');

    await vi.waitFor(() => {
      expect(dom.window.document.getElementById('create-addr-btn')).not.toBeNull();
    });
    dom.window.document.getElementById('create-addr-btn')!.click();

    const values = {
      'addr-name': 'Obra Nueva',
      'addr-address': 'C/ Nou 3',
      'addr-city': 'Palma',
      'addr-postalCode': '07003',
      'addr-province': 'Illes Balears',
    };
    for (const [id, value] of Object.entries(values)) {
      (dom.window.document.getElementById(id) as HTMLInputElement).value = value;
    }
    dom.window.document.getElementById('create-form')!
      .dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    (dom.window.document.getElementById('btn-create') as HTMLButtonElement).click();

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][0]).toContain('/shipping-addresses?idempotencyKey=');
    expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ Authorization: `Bearer ${POPUP_JWT}` });
    const description = JSON.parse(fetchImpl.mock.calls[1][1].body).desc;
    expect(description).toContain(
      'query=C%2F%20Nou%203%2C%2007003%20Palma%2C%20Illes%20Balears%2C%20Espa%C3%B1a'
    );
    expect(description).toContain('{{ contact: Cliente Uno | Obra Nueva }}');
    const saved = trello.set.mock.calls.find((call) => call[2] === 'holdedData')?.[3];
    expect(saved.addressMapQuery).toBe('C/ Nou 3, 07003 Palma, Illes Balears, España');

    dom.window.close();
  });

  it('keeps the exact casing of a maps URL typed as a new address', async () => {
    const { dom, trello } = installPopupDom('<div id="addresses"></div>');
    const pending = {
      contactId: 'customer-1',
      contactName: 'Cliente Uno',
      billAddress: { address: '', city: '', postalCode: '', province: '' },
      shippingAddresses: [],
    };
    trello.get
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(pending);
    trello.card.mockResolvedValue({ id: 'card-1', desc: '' });
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchImpl);

    await import('./popups/select-address');

    await vi.waitFor(() => {
      expect(dom.window.document.getElementById('create-addr-btn')).not.toBeNull();
    });
    dom.window.document.getElementById('create-addr-btn')!.click();

    const values = {
      'addr-name': 'Finca Muro',
      'addr-address': ' https://maps.app.goo.gl/uukbawpsphzbybm7 ',
      'addr-city': 'Muro',
      'addr-postalCode': '07440',
      'addr-province': 'Illes Balears',
    };
    for (const [id, value] of Object.entries(values)) {
      (dom.window.document.getElementById(id) as HTMLInputElement).value = value;
    }
    dom.window.document.getElementById('create-form')!
      .dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    (dom.window.document.getElementById('btn-create') as HTMLButtonElement).click();

    await vi.waitFor(() => expect(trello.closePopup).toHaveBeenCalled());
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).address)
      .toBe('https://maps.app.goo.gl/uukbawpsphzbybm7');
    const description = JSON.parse(fetchImpl.mock.calls[1][1].body).desc;
    expect(description).toContain(
      '**Dirección:** [Finca Muro · 07440 Muro, Illes Balears, España ↗](https://maps.app.goo.gl/uukbawpsphzbybm7)'
    );

    dom.window.close();
  });
});
