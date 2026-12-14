import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import rawWorker from './index';
import { clearTrelloKeyCache, signAttachmentUrl, verifyTrelloJwt } from './auth';
import {
  TEST_POWERUP_ID,
  createTrelloSigner,
  publicKeysResponse,
  trelloClaims,
  type TrelloTestSigner,
} from './test-support/trello-jwt';

const ALLOWED_ORIGIN = 'https://trello-link-holded-power-up.pages.dev';

const env = {
  EF_INTERNAL_API_KEY: 'efk_test',
  REPORT_WEBHOOK_TOKEN: 'report-token',
  TRELLO_POWERUP_ID: TEST_POWERUP_ID,
  ALLOWED_ORIGIN,
  ATTACHMENT_URL_SECRET: 'attachment-secret-for-tests',
};

let trelloSigner: TrelloTestSigner;
let validJwt: string;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

beforeAll(async () => {
  trelloSigner = await createTrelloSigner();
  validJwt = await trelloSigner.sign(trelloClaims(nowSeconds()));
});

// Warm the isolate's Trello key cache so route tests only see their own upstream fetches.
beforeEach(async () => {
  clearTrelloKeyCache();
  await verifyTrelloJwt(validJwt, env, nowSeconds(), async () => publicKeysResponse([trelloSigner.publicKeyPem]));
});

function withTrelloJwt(request: Request): Request {
  if (request.headers.has('Authorization')) return request;
  const headers = new Headers(request.headers);
  headers.set('Authorization', `Bearer ${validJwt}`);
  return new Request(request, { headers });
}

/** Adds `exp` and `sig` as the attachment list does (valid for 15 minutes by default). */
async function signAttachment(
  url: URL,
  parts: { type: string; documentId: string; attachmentId: string },
  exp = nowSeconds() + 900,
): Promise<URL> {
  url.searchParams.set('exp', String(exp));
  url.searchParams.set('sig', await signAttachmentUrl(env.ATTACHMENT_URL_SECRET, { ...parts, exp }));
  return url;
}

/** The Worker as the Power-Up calls it: every request carries a valid Trello JWT. */
const worker = {
  fetch: (request: Request, workerEnv: Parameters<typeof rawWorker.fetch>[1]) =>
    rawWorker.fetch(withTrelloJwt(request), workerEnv),
};

describe('Holded proxy Worker V2 routes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('searches contacts through the internal API and maps summaries', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      items: [{
        id: 'contact-1',
        name: 'Acme',
        code: 'B123',
        vatnumber: 'ESB123',
        tradeName: 'Acme SL',
        email: 'a@acme.es',
        phone: '971',
        mobile: '600',
        type: 'client',
        customId: 'C-1',
      }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/contacts/search?q=Acme'),
      env,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.app.electricaferrer.es/internal/v1/contacts?query=Acme&limit=30');
    expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer efk_test' });
    expect(body).toEqual({
      total: 1,
      results: [{
        id: 'contact-1',
        name: 'Acme',
        code: 'B123',
        vatnumber: 'ESB123',
        tradeName: 'Acme SL',
        email: 'a@acme.es',
        phone: '971',
        mobile: '600',
        type: 'client',
        customId: 'C-1',
      }],
    });
  });

  it('returns an empty contact search without hitting the internal API for a blank query', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(new Request('https://proxy.test/contacts/search?q='), env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ total: 0, results: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('searches projects through the internal API and surfaces the client and code', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      items: [{
        id: 'project-1',
        name: 'Obra Norte',
        key: 'AUT3',
        contactName: 'Melchor Mascaró S.A.',
        status: '0',
        archived: false,
      }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/projects/search?q=Obra'),
      env,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.app.electricaferrer.es/internal/v1/projects?query=Obra&limit=30');
    expect(body).toEqual({
      total: 1,
      results: [{ id: 'project-1', name: 'Obra Norte', contactName: 'Melchor Mascaró S.A.', key: 'AUT3' }],
    });
  });

  it('forwards report requests with the server token and selected invoice filter', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(internalJson({
      ok: true,
      requestId: 'report-1',
      status: 'queued',
      acceptedAt: '2026-09-17T10:30:00.000Z',
    }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: 'report-1',
          customerId: 'contact-1',
          projectId: 'project-1',
          estimateId: 'estimate-1',
          email: ['operator@example.com', 'team@example.com'],
          filters: {
            invoiceStatus: 'all',
            approvalStatus: 'approved',
            extraStatus: 'not_extra',
            sourceStatus: 'with_salesorder',
            textQuery: 'avería',
          },
        }),
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://script.google.com/macros/s/AKfycbxIRCGF-J5lJp4JtmIIUSxF4P0ZbwVSH8NMLZkYO47OQk3-yIcNpqrlF8SqA488eZLo/exec',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      }),
    );
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      token: 'report-token',
      requestId: 'report-1',
      customerId: 'contact-1',
      projectId: 'project-1',
      estimateId: 'estimate-1',
      email: ['operator@example.com', 'team@example.com'],
      filters: {
        invoiceStatus: 'all',
        approvalStatus: 'approved',
        extraStatus: 'not_extra',
        sourceStatus: 'with_salesorder',
        docNumberQuery: '',
        textQuery: 'avería',
        productQuery: '',
        tagQuery: '',
        warehouseQuery: '',
        minTotal: '',
        maxTotal: '',
      },
    });
    expect(await response.json()).toEqual({
      ok: true,
      requestId: 'report-1',
      status: 'queued',
      acceptedAt: '2026-09-17T10:30:00.000Z',
    });
  });

});

const INTERNAL_BASE = 'https://api.app.electricaferrer.es/internal/v1';
const envV2 = { ...env, EF_INTERNAL_API_KEY: 'efk_test' };

function internalJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Worker /v2 internal-API document routes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('proxies paginated attachment metadata with safe local download URLs', async () => {
    const attachmentId = '2026-07-24 16.45.02 cuadro final instalación.jpg';
    const downloadUrl = `${INTERNAL_BASE}/waybills/abcdef0123456789abcdef01/attachments/${encodeURIComponent(attachmentId)}`;
    const fetchImpl = vi.fn().mockResolvedValue(internalJson({
      items: [{
        id: attachmentId,
        name: attachmentId,
        contentType: 'image/jpeg',
        size: 2048,
        createdAt: '2026-07-24T12:00:00Z',
        downloadUrl,
      }],
      hasMore: true,
      nextCursor: 'next-page',
    }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/waybills/abcdef0123456789abcdef01/attachments?cursor=current-page'),
      envV2,
    );

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledWith(
      `${INTERNAL_BASE}/waybills/abcdef0123456789abcdef01/attachments?cursor=current-page`,
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer efk_test' }),
      }),
    );
    const body = await response.json();
    expect(body).toEqual({
      items: [{
        id: attachmentId,
        name: attachmentId,
        mimeType: 'image/jpeg',
        size: 2048,
        createdAt: '2026-07-24T12:00:00Z',
        url: expect.any(String),
      }],
      hasMore: true,
      nextCursor: 'next-page',
    });
    const proxyUrl = new URL(body.items[0].url, 'https://proxy.test');
    expect(decodeURIComponent(proxyUrl.pathname.split('/').at(-1))).toBe(attachmentId);
    expect(proxyUrl.searchParams.get('name')).toBe(attachmentId);
    expect(proxyUrl.searchParams.get('source')).toBe(downloadUrl);
    expect(body.items[0].url).not.toContain('efk_test');
  });

  it('streams an attachment without exposing the internal integration key', async () => {
    const attachmentId = '2026-07-24 16.45.02 cuadro final instalación.jpg';
    const downloadUrl = `${INTERNAL_BASE}/waybills/abcdef0123456789abcdef01/attachments/${encodeURIComponent(attachmentId)}?version=2`;
    const proxyUrl = new URL(
      `https://proxy.test/v2/documents/waybills/abcdef0123456789abcdef01/attachments/${encodeURIComponent(attachmentId)}`,
    );
    proxyUrl.searchParams.set('name', 'cuadro.jpg');
    proxyUrl.searchParams.set('source', downloadUrl);
    await signAttachment(proxyUrl, { type: 'waybills', documentId: 'abcdef0123456789abcdef01', attachmentId });
    const fetchImpl = vi.fn().mockResolvedValue(new Response('image-body', {
      headers: {
        'Content-Type': 'image/jpeg',
        'Content-Length': '10',
        'Content-Disposition': 'attachment; filename="upstream.jpg"',
      },
    }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request(proxyUrl),
      envV2,
    );

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledWith(
      downloadUrl,
      expect.objectContaining({
        method: 'GET',
        headers: {
          Accept: 'application/octet-stream',
          Authorization: 'Bearer efk_test',
          'X-EF-Client': 'trello-power-up/1.1.0',
        },
      }),
    );
    expect(response.headers.get('Content-Type')).toBe('image/jpeg');
    expect(response.headers.get('Content-Disposition')).toBe('inline; filename="cuadro.jpg"');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Authorization')).toBeNull();
    expect(await response.text()).toBe('image-body');
  });

  it('rejects a tampered attachment source without sending the integration key', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const proxyUrl = new URL(
      'https://proxy.test/v2/documents/waybills/abcdef0123456789abcdef01/attachments/foto.png',
    );
    proxyUrl.searchParams.set(
      'source',
      'https://api.app.electricaferrer.es/internal/v1/contacts/contact-1',
    );
    await signAttachment(proxyUrl, { type: 'waybills', documentId: 'abcdef0123456789abcdef01', attachmentId: 'foto.png' });

    const response = await worker.fetch(new Request(proxyUrl), envV2);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_REQUEST', message: 'La URL del adjunto no es válida.' },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps sales-orders with no shipped-items and an empty relation when no POs match', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false }, readiness: 'ready' });
      }
      return internalJson({
        items: [{
          id: 'so-1',
          docNumber: 'PV-26-008005',
          issueDate: '2026-07-14',
          dueDate: null,
          status: 'partial',
          rawStatus: 'processing',
          isDraft: false,
          approvedAt: '2026-07-14T08:45:00Z',
          customer: { id: 'contact-1', name: 'Acme' },
          projects: [{ id: 'project-1', name: 'Obra', color: '#fff' }],
          totalUnits: 10,
          deliveryCount: 1,
          internalStatus: 'partially_prepared',
          notes: 'Entregar por fases.',
          internalNotes: 'Coordinar con almacén.',
          attachmentsUrl: '/internal/v1/sales-orders/so-1/attachments',
        }],
        pagination: { page: 1, pageSize: 10, hasMore: true },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&page=1&scope=matched&projectId=project-1'),
      envV2,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    const calledUrls = fetchImpl.mock.calls.map((call) => call[0]);
    expect(calledUrls).toContain(`${INTERNAL_BASE}/sales-orders?customerId=contact-1&projectId=project-1&page=1&pageSize=10`);
    expect(calledUrls).toContain(`${INTERNAL_BASE}/purchase-orders?customerId=contact-1&projectId=project-1&page=1&pageSize=100`);
    expect(calledUrls).toContain(`${INTERNAL_BASE}/waybills?customerId=contact-1&projectId=project-1&page=1&pageSize=100`);
    expect(calledUrls.some((url: string) => url.includes('/shipped-items'))).toBe(false);
    expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer efk_test' });
    expect(body).toEqual({
      type: 'sales-orders',
      scope: 'matched',
      page: 1,
      pageSize: 10,
      hasMore: true,
      results: [{
        type: 'sales-orders',
        id: 'so-1',
        documentNumber: 'PV-26-008005',
        url: 'https://app.holded.com/sales/orders#open:salesorder-so-1',
        internalStatus: 'partially_prepared',
        issueDate: '2026-07-14',
        approvedAt: '2026-07-14T08:45:00Z',
        dueDate: null,
        deliveryCount: 1,
        totalUnits: 10,
        notes: 'Entregar por fases.',
        internalNotes: 'Coordinar con almacén.',
        attachmentsUrl: '/v2/documents/sales-orders/so-1/attachments',
        projects: [{ id: 'project-1', name: 'Obra', color: '#fff' }],
        purchaseOrders: [],
        waybills: [],
      }],
    });
  });

  it('includes the sales-order creation date and creator from document events', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/documents/sales-order/so-creator/events')) {
        return internalJson({
          items: [{
            type: 'document.created',
            occurredAt: '2026-08-18T13:25:44.078Z',
            user: { email: 'creator@example.com', name: 'Andrés Gamundí Campomar' },
          }],
          hasMore: false,
          nextCursor: null,
        });
      }
      if (input.includes('/purchase-orders') || input.includes('/waybills')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false }, readiness: 'ready' });
      }
      return internalJson({
        items: [{
          id: 'so-creator',
          docNumber: 'PV-26-008783',
          issueDate: '2026-08-18',
          dueDate: null,
          status: 'pending',
          rawStatus: '0',
          isDraft: false,
          approvedAt: null,
          customer: { id: 'contact-1', name: 'Acme' },
          projects: [],
          totalUnits: 1,
          deliveryCount: 0,
          internalStatus: 'requested',
          notes: null,
          internalNotes: null,
          attachmentsUrl: '/internal/v1/sales-orders/so-creator/attachments',
        }],
        pagination: { page: 1, pageSize: 10, hasMore: false },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&page=1&scope=matched'),
      envV2,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.results[0]).toMatchObject({
      id: 'so-creator',
      createdAt: '2026-08-18T13:25:44.078Z',
      createdBy: 'Andrés Gamundí Campomar',
    });
    expect(fetchImpl.mock.calls.map((call) => call[0])).toContain(
      `${INTERNAL_BASE}/documents/sales-order/so-creator/events?limit=50`,
    );
  });

  it('includes the work-report creation date and creator from document events', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/documents/waybill/wb-creator/events')) {
        return internalJson({
          items: [{
            type: 'document.created',
            occurredAt: '2026-08-17T09:15:00.000Z',
            user: { name: 'Creador del documento' },
          }, {
            type: 'work.registered',
            occurredAt: '2026-08-18T13:25:44.078Z',
            user: { name: 'Marta Ferrer' },
          }],
          hasMore: false,
          nextCursor: null,
        });
      }
      return internalJson({
        items: [{
          id: 'wb-creator',
          docNumber: 'ALB-26-000123',
          kind: 'labour',
          issueDate: '2026-08-18',
          status: 'pending',
          rawStatus: '0',
          approvedAt: null,
          workflowStatus: 'prepared',
          customer: { id: 'contact-1', name: 'Acme' },
          projects: [],
          sourceOrder: null,
          notes: null,
          internalNotes: null,
          attachmentsUrl: '/internal/v1/waybills/wb-creator/attachments',
        }],
        pagination: { page: 1, pageSize: 10, hasMore: false },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=waybills&category=work&page=1&scope=matched'),
      envV2,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.results[0]).toMatchObject({
      id: 'wb-creator',
      createdAt: '2026-08-18T13:25:44.078Z',
      createdBy: 'Marta Ferrer',
    });
    expect(fetchImpl.mock.calls.map((call) => call[0])).toContain(
      `${INTERNAL_BASE}/documents/waybill/wb-creator/events?limit=50`,
    );
  });

  it('maps purchase-order arrival date and enriches its creator from document events', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/documents/purchase-order/po-creator/events')) {
        return internalJson({
          items: [{
            type: 'document.created',
            occurredAt: '2026-08-18T13:25:44.078Z',
            user: { name: 'Joan Ferrer' },
          }],
          hasMore: false,
          nextCursor: null,
        });
      }
      if (input.includes('/purchase-orders')) {
        return internalJson({
          items: [{
            id: 'po-creator',
            docNumber: 'PC-26-001102',
            issueDate: '2026-08-18',
            dueDate: '2026-08-25',
            approvedAt: null,
            supplier: { id: 'supplier-1', name: 'Rexel' },
            projects: [],
            sourceOrder: { id: 'so-creator', docNumber: 'PV-26-008784' },
            internalStatus: 'review',
          }],
          pagination: { page: 1, pageSize: 100, hasMore: false },
          readiness: 'ready',
        });
      }
      if (input.includes('/waybills')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false }, readiness: 'ready' });
      }
      return internalJson({
        items: [{
          id: 'so-creator',
          docNumber: 'PV-26-008784',
          issueDate: '2026-08-18',
          dueDate: null,
          approvedAt: null,
          projects: [],
          internalStatus: 'requested',
        }],
        pagination: { page: 1, pageSize: 10, hasMore: false },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&page=1&scope=matched'),
      envV2,
    );
    const body = await response.json() as {
      results: Array<{ purchaseOrders: Array<Record<string, unknown>> }>;
    };

    expect(response.status).toBe(200);
    expect(body.results[0].purchaseOrders[0]).toMatchObject({
      id: 'po-creator',
      dueDate: '2026-08-25',
      createdAt: '2026-08-18T13:25:44.078Z',
      createdBy: 'Joan Ferrer',
    });
    expect(fetchImpl.mock.calls.map((call) => call[0])).toContain(
      `${INTERNAL_BASE}/documents/purchase-order/po-creator/events?limit=50`,
    );
  });

  it('maps creation metadata on invoice and estimate summaries', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/estimates')) {
        return internalJson({
          items: [{
            id: 'estimate-creator', docNumber: 'PRE-CREATOR', issueDate: '2026-08-18',
            createdAt: '2026-08-18T13:25:44.078Z', createdBy: 'Creador PRE', projects: [],
          }],
          hasMore: false, nextCursor: null, readiness: 'ready',
        });
      }
      return internalJson({
        items: [{
          id: 'invoice-creator', docNumber: 'F-CREATOR', issueDate: '2026-08-18',
          createdAt: '2026-08-18T13:25:44.078Z', createdBy: 'Creador FAC', projects: [],
        }],
        pagination: { page: 1, pageSize: 10, hasMore: false },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const invoiceResponse = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=invoices&page=1&scope=matched'),
      envV2,
    );
    const estimateResponse = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=estimates&scope=matched'),
      envV2,
    );
    const invoiceBody = await invoiceResponse.json() as { results: Array<Record<string, unknown>> };
    const estimateBody = await estimateResponse.json() as { results: Array<Record<string, unknown>> };

    expect(invoiceBody.results[0]).toMatchObject({ createdAt: '2026-08-18T13:25:44.078Z', createdBy: 'Creador FAC' });
    expect(estimateBody.results[0]).toMatchObject({ createdAt: '2026-08-18T13:25:44.078Z', createdBy: 'Creador PRE' });
  });

  it('nests purchase orders under their source sales order and drops orphan/off-page POs', async () => {
    const salesOrder = (id: string, docNumber: string) => ({
      id,
      docNumber,
      issueDate: '2026-07-14',
      dueDate: null,
      status: 'partial',
      rawStatus: 'processing',
      isDraft: false,
      approvedAt: null,
      customer: { id: 'contact-1', name: 'Acme' },
      projects: [],
      totalUnits: 5,
      deliveryCount: 0,
      internalStatus: 'in_process',
    });
    const purchaseOrder = (id: string, docNumber: string, sourceId: string | null) => ({
      id,
      docNumber,
      issueDate: '2026-07-13',
      dueDate: null,
      status: 'partial',
      rawStatus: 'processing',
      isDraft: false,
      approvedAt: '2026-07-13T10:15:00Z',
      supplier: { id: 'supplier-1', name: 'Rexel' },
      projects: [],
      totalUnits: 5,
      total: 250,
      currency: 'EUR',
      receiptCount: 0,
      internalStatus: 'awaiting_receipt',
      notes: 'Material reservado.',
      internalNotes: 'Confirmar plazo con proveedor.',
      attachments: [],
      sourceOrder: sourceId ? { id: sourceId, docNumber: 'PV-26-008005' } : null,
    });

    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders')) {
        return internalJson({
          items: [
            purchaseOrder('po-1', 'PC-26-001101', 'so-1'),
            purchaseOrder('po-2', 'PC-26-001102', 'so-1'),
            purchaseOrder('po-3', 'PC-26-001103', null),        // orphan, dropped
            purchaseOrder('po-4', 'PC-26-001104', 'so-off-page'), // off page, dropped
          ],
          pagination: { page: 1, pageSize: 100, hasMore: false },
          readiness: 'ready',
        });
      }
      return internalJson({
        items: [salesOrder('so-1', 'PV-26-008005'), salesOrder('so-2', 'PV-26-008006')],
        pagination: { page: 1, pageSize: 10, hasMore: false },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&page=1&scope=all'),
      envV2,
    );
    const body = await response.json() as { results: Array<{ id: string; purchaseOrders: Array<Record<string, unknown>> }> };

    expect(response.status).toBe(200);
    expect(body.results[0].id).toBe('so-1');
    expect(body.results[0].purchaseOrders).toEqual([
      {
        type: 'purchase-orders',
        id: 'po-1',
        documentNumber: 'PC-26-001101',
        url: 'https://app.holded.com/sales/orders#open:order-po-1',
        internalStatus: 'awaiting_receipt',
        issueDate: '2026-07-13',
        dueDate: null,
        approvedAt: '2026-07-13T10:15:00Z',
        supplier: { id: 'supplier-1', name: 'Rexel' },
        total: 250,
        currency: 'EUR',
        notes: 'Material reservado.',
        internalNotes: 'Confirmar plazo con proveedor.',
        attachments: [],
        projects: [],
      },
      expect.objectContaining({ id: 'po-2', documentNumber: 'PC-26-001102' }),
    ]);
    expect(body.results[1].id).toBe('so-2');
    expect(body.results[1].purchaseOrders).toEqual([]);
  });

  it('nests only material and refund waybills and drops orphan/off-page relations', async () => {
    const salesOrder = (id: string, docNumber: string) => ({
      id,
      docNumber,
      issueDate: '2026-07-14',
      dueDate: null,
      projects: [],
      totalUnits: 5,
      deliveryCount: 1,
      internalStatus: 'in_process',
    });
    const waybill = (id: string, docNumber: string, sourceId: string | null, kind: string) => ({
      id,
      docNumber,
      kind,
      issueDate: '2026-07-15',
      workflowStatus: 'delivered',
      approvedAt: '2026-07-16',
      projects: [],
      sourceOrder: sourceId ? { id: sourceId, docNumber: 'PV-26-008005' } : null,
    });

    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/documents/waybill/wb-1/events')) {
        return internalJson({
          items: [{
            type: 'document.created',
            occurredAt: '2026-08-18T13:25:44.078Z',
            user: { name: 'Creador ALB' },
          }],
          hasMore: false,
          nextCursor: null,
        });
      }
      if (input.includes('/purchase-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }
      if (input.includes('/waybills')) {
        return internalJson({
          items: [
            waybill('wb-1', 'ALB-26-000123', 'so-1', 'material'),
            waybill('wb-2', 'ALB-26-000124', 'so-1', 'refund'),
            waybill('wb-3', 'ALB-26-000125', 'so-1', 'labour'),
            waybill('wb-4', 'ALB-26-000126', 'so-1', 'extra'),
            waybill('wb-5', 'ALB-26-000127', null, 'material'),
            waybill('wb-6', 'ALB-26-000128', 'so-off-page', 'refund'),
          ],
          pagination: { page: 1, pageSize: 100, hasMore: false },
        });
      }
      return internalJson({
        items: [salesOrder('so-1', 'PV-26-008005'), salesOrder('so-2', 'PV-26-008006')],
        pagination: { page: 1, pageSize: 10, hasMore: false },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&scope=all'),
      envV2,
    );
    const body = await response.json() as {
      results: Array<{ id: string; waybills: Array<Record<string, unknown>> }>;
    };

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls.map((call) => call[0])).toContain(
      `${INTERNAL_BASE}/waybills?customerId=contact-1&page=1&pageSize=100`,
    );
    expect(body.results[0].waybills).toEqual([
      {
        type: 'waybills',
        id: 'wb-1',
        documentNumber: 'ALB-26-000123',
        url: 'https://app.holded.com/sales/waybills#open:waybill-wb-1',
        kind: 'material',
        issueDate: '2026-07-15',
        workflowStatus: 'delivered',
        approvedAt: '2026-07-16',
        createdAt: '2026-08-18T13:25:44.078Z',
        createdBy: 'Creador ALB',
        sourceOrder: { id: 'so-1', docNumber: 'PV-26-008005' },
        projects: [],
      },
      {
        type: 'waybills',
        id: 'wb-2',
        documentNumber: 'ALB-26-000124',
        url: 'https://app.holded.com/sales/waybills#open:waybill-wb-2',
        kind: 'refund',
        issueDate: '2026-07-15',
        workflowStatus: 'delivered',
        approvedAt: '2026-07-16',
        sourceOrder: { id: 'so-1', docNumber: 'PV-26-008005' },
        projects: [],
      },
    ]);
    expect(body.results[1].waybills).toEqual([]);
  });

  it('preserves creators for unclassified warehouse waybills in Pedidos', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/documents/waybill/wb-unclassified/events')) {
        return internalJson({
          items: [{
            type: 'document.created',
            occurredAt: '2026-08-18T13:25:44.078Z',
            user: { name: 'Creador del almacén' },
          }],
          hasMore: false,
          nextCursor: null,
        });
      }
      if (input.includes('/purchase-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }
      if (input.includes('/waybills')) {
        return internalJson({
          items: [{
            id: 'wb-unclassified',
            docNumber: 'ALB-SIN-CLASIFICAR',
            kind: 'unclassified',
            issueDate: '2026-08-18',
            workflowStatus: 'prepared',
            sourceOrder: null,
            projects: [],
          }],
          pagination: { page: 1, pageSize: 100, hasMore: false },
        });
      }
      return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&view=orders&page=1&scope=all'),
      envV2,
    );
    const body = await response.json() as { results: Array<Record<string, unknown>> };

    expect(response.status).toBe(200);
    expect(body.results[0]).toMatchObject({
      id: 'wb-unclassified',
      createdAt: '2026-08-18T13:25:44.078Z',
      createdBy: 'Creador del almacén',
    });
  });

  it('combines linked warehouse movements and standalone returns in the Pedidos view', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }
      if (input.includes('/waybills')) {
        return internalJson({
          items: [
            { id: 'material', docNumber: 'ALB-MATERIAL', kind: 'material', issueDate: '2026-07-15', workflowStatus: 'delivered', sourceOrder: { id: 'so-1', docNumber: 'PV-1' }, projects: [] },
            { id: 'refund', docNumber: 'ALB-DEVOLUCION', kind: 'refund', issueDate: '2026-07-16', workflowStatus: 'prepared', sourceOrder: null, projects: [] },
            { id: 'unclassified', docNumber: 'ALB-SIN-CLASIFICAR', kind: 'unclassified', issueDate: '2026-07-13', workflowStatus: 'prepared', sourceOrder: null, projects: [] },
            { id: 'labour', docNumber: 'ALB-TRABAJO', kind: 'labour', issueDate: '2026-07-17', workflowStatus: 'prepared', sourceOrder: null, projects: [] },
          ],
          pagination: { page: 1, pageSize: 100, hasMore: false },
        });
      }
      return internalJson({
        items: [{ id: 'so-1', docNumber: 'PV-1', issueDate: '2026-07-14', internalStatus: 'in_process', projects: [] }],
        pagination: { page: 1, pageSize: 100, hasMore: false },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&view=orders&page=1&scope=all'),
      envV2,
    );
    const body = await response.json() as {
      results: Array<{ id: string; waybills?: Array<{ id: string }> }>;
    };

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls.map((call) => call[0])).toContain(
      `${INTERNAL_BASE}/sales-orders?customerId=contact-1&page=1&pageSize=100`,
    );
    expect(body.results.map((item) => item.id)).toEqual(['refund', 'so-1', 'unclassified']);
    expect(body.results[1].waybills?.map((item) => item.id)).toEqual(['material']);
  });

  it('loads Pedidos beyond the tenth upstream sales-order page', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders') || input.includes('/waybills')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }

      const page = Number(new URL(input).searchParams.get('page'));
      const items = page <= 10
        ? Array.from({ length: 100 }, (_, index) => ({
            id: `so-${(page - 1) * 100 + index + 1}`,
            docNumber: `PV-${(page - 1) * 100 + index + 1}`,
            issueDate: '2026-07-15',
            internalStatus: 'in_process',
            projects: [],
          }))
        : [{ id: 'so-1001', docNumber: 'PV-1001', issueDate: '2026-07-14', internalStatus: 'in_process', projects: [] }];
      return internalJson({
        items,
        pagination: { page, pageSize: 100, hasMore: page < 11 },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&view=orders&page=101&scope=all'),
      envV2,
    );
    const body = await response.json() as { hasMore: boolean; results: Array<{ id: string }> };

    expect(response.status).toBe(200);
    expect(body.results.map((item) => item.id)).toEqual(['so-1001']);
    expect(body.hasMore).toBe(false);
    expect(fetchImpl.mock.calls.map((call) => call[0])).toContain(
      `${INTERNAL_BASE}/sales-orders?customerId=contact-1&page=11&pageSize=100`,
    );
  });

  it('finds standalone Pedidos movements after earlier work-report-only waybill pages', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders') || input.includes('/sales-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }

      const page = Number(new URL(input).searchParams.get('page'));
      const items = page <= 10
        ? Array.from({ length: 100 }, (_, index) => ({
            id: `labour-${(page - 1) * 100 + index + 1}`,
            docNumber: `ALB-TRABAJO-${(page - 1) * 100 + index + 1}`,
            kind: 'labour',
            issueDate: '2026-07-15',
            workflowStatus: 'prepared',
            sourceOrder: null,
            projects: [],
          }))
        : [{
            id: 'refund-1001',
            docNumber: 'ALB-DEVOLUCION-1001',
            kind: 'refund',
            issueDate: '2026-07-14',
            workflowStatus: 'prepared',
            sourceOrder: null,
            projects: [],
          }];
      return internalJson({
        items,
        pagination: { page, pageSize: 100, hasMore: page < 11 },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&view=orders&page=1&scope=all'),
      envV2,
    );
    const body = await response.json() as { hasMore: boolean; results: Array<{ id: string }> };

    expect(response.status).toBe(200);
    expect(body.results.map((item) => item.id)).toEqual(['refund-1001']);
    expect(body.hasMore).toBe(false);
    expect(fetchImpl.mock.calls.map((call) => call[0])).toContain(
      `${INTERNAL_BASE}/waybills?customerId=contact-1&page=11&pageSize=100`,
    );
  });

  it('uses a stable Pedidos source window across UI pages', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }
      if (input.includes('/sales-orders')) {
        return internalJson({
          items: Array.from({ length: 15 }, (_, index) => ({
            id: `so-${index + 1}`,
            docNumber: `PV-${index + 1}`,
            issueDate: '2020-01-01',
            internalStatus: 'in_process',
            projects: [],
          })),
          pagination: { page: 1, pageSize: 100, hasMore: false },
        });
      }

      const page = Number(new URL(input).searchParams.get('page'));
      return internalJson({
        items: [{
          id: `wb-${page}`,
          docNumber: `ALB-${page}`,
          kind: 'refund',
          issueDate: '2026-07-15',
          workflowStatus: 'prepared',
          sourceOrder: null,
          projects: [],
        }],
        pagination: { page, pageSize: 100, hasMore: page < 12 },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const responses = await Promise.all([1, 2, 3].map((page) => worker.fetch(
      new Request(`https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&view=orders&page=${page}&scope=all`),
      envV2,
    )));
    const pages = await Promise.all(responses.map(async (response) => {
      expect(response.status).toBe(200);
      const body = await response.json() as { results: Array<{ id: string }> };
      return body.results.map((item) => item.id);
    }));

    expect(pages).toEqual([
      Array.from({ length: 10 }, (_, index) => `wb-${index + 1}`),
      ['wb-11', 'wb-12', ...Array.from({ length: 8 }, (_, index) => `so-${index + 1}`)],
      Array.from({ length: 7 }, (_, index) => `so-${index + 9}`),
    ]);
  });

  it('loads later warehouse waybill pages for the Pedidos shown on the requested page', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }
      if (input.includes('/sales-orders')) {
        return internalJson({
          items: Array.from({ length: 100 }, (_, index) => ({
            id: `so-${index + 1}`,
            docNumber: `PV-${index + 1}`,
            issueDate: '2026-07-15',
            internalStatus: 'in_process',
            projects: [],
          })),
          pagination: { page: 1, pageSize: 100, hasMore: false },
        });
      }

      const page = Number(new URL(input).searchParams.get('page'));
      const items = page === 1
        ? [
            ...Array.from({ length: 99 }, (_, index) => ({
              id: `labour-${index + 1}`,
              docNumber: `ALB-TRABAJO-${index + 1}`,
              kind: 'labour',
              issueDate: '2026-07-15',
              workflowStatus: 'prepared',
              sourceOrder: null,
              projects: [],
            })),
            { id: 'mat-a', docNumber: 'ALB-MATERIAL-A', kind: 'material', issueDate: '2026-07-15', workflowStatus: 'prepared', sourceOrder: { id: 'so-1', docNumber: 'PV-1' }, projects: [] },
          ]
        : [{ id: 'mat-b', docNumber: 'ALB-MATERIAL-B', kind: 'material', issueDate: '2026-07-15', workflowStatus: 'prepared', sourceOrder: { id: 'so-1', docNumber: 'PV-1' }, projects: [] }];
      return internalJson({ items, pagination: { page, pageSize: 100, hasMore: page < 2 } });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&view=orders&page=1&scope=all'),
      envV2,
    );
    const body = await response.json() as { results: Array<{ id: string; waybills: Array<{ id: string }> }> };

    expect(response.status).toBe(200);
    expect(body.results[0]).toMatchObject({ id: 'so-1', waybills: [{ id: 'mat-a' }, { id: 'mat-b' }] });
    expect(fetchImpl.mock.calls.map((call) => call[0])).toContain(
      `${INTERNAL_BASE}/waybills?customerId=contact-1&page=2&pageSize=100`,
    );
  });

  it('keeps a related warehouse waybill out of standalone Pedidos until its order page is loaded', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }
      if (input.includes('/waybills')) {
        return internalJson({
          items: [{
            id: 'mat-150',
            docNumber: 'ALB-MATERIAL-150',
            kind: 'material',
            issueDate: '2026-07-20',
            workflowStatus: 'prepared',
            sourceOrder: { id: 'so-150', docNumber: 'PV-150' },
            projects: [],
          }],
          pagination: { page: 1, pageSize: 100, hasMore: false },
        });
      }

      const page = Number(new URL(input).searchParams.get('page'));
      return internalJson({
        items: Array.from({ length: 100 }, (_, index) => {
          const id = (page - 1) * 100 + index + 1;
          return { id: `so-${id}`, docNumber: `PV-${id}`, issueDate: '2026-07-15', internalStatus: 'in_process', projects: [] };
        }),
        pagination: { page, pageSize: 100, hasMore: page < 2 },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const firstPageResponse = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&view=orders&page=1&scope=all'),
      envV2,
    );
    const firstPage = await firstPageResponse.json() as { results: Array<{ id: string; type: string }> };

    const laterPageResponse = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&view=orders&page=15&scope=all'),
      envV2,
    );
    const laterPage = await laterPageResponse.json() as { results: Array<{ id: string; waybills: Array<{ id: string }> }> };

    expect(firstPageResponse.status).toBe(200);
    expect(firstPage.results.map((item) => item.id)).not.toContain('mat-150');
    expect(laterPageResponse.status).toBe(200);
    expect(laterPage.results.at(-1)).toMatchObject({ id: 'so-150', waybills: [{ id: 'mat-150' }] });
  });

  it('caps Pedidos source scans at the common fixed window', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }
      if (input.includes('/sales-orders')) {
        return internalJson({
          items: Array.from({ length: 11 }, (_, index) => ({
            id: `so-${index + 1}`,
            docNumber: `PV-${index + 1}`,
            issueDate: '2026-07-15',
            internalStatus: 'in_process',
            projects: [],
          })),
          pagination: { page: 1, pageSize: 100, hasMore: false },
        });
      }

      const page = Number(new URL(input).searchParams.get('page'));
      if (page > 15) throw new Error('Pedidos must not request waybill page 16');
      return internalJson({
        items: [{
          id: `mat-${page}`,
          docNumber: `ALB-MATERIAL-${page}`,
          kind: 'material',
          issueDate: '2026-07-15',
          workflowStatus: 'prepared',
          sourceOrder: { id: 'so-1', docNumber: 'PV-1' },
          projects: [],
        }],
        pagination: { page, pageSize: 100, hasMore: true },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&view=orders&page=1&scope=all'),
      envV2,
    );
    const body = await response.json() as { hasMore: boolean; results: Array<{ id: string; waybills: Array<{ id: string }> }> };

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ hasMore: true });
    expect(body.results[0]).toMatchObject({ id: 'so-1', waybills: Array.from({ length: 15 }, (_, index) => ({ id: `mat-${index + 1}` })) });
    expect(fetchImpl.mock.calls.map((call) => call[0])).toContain(
      `${INTERNAL_BASE}/waybills?customerId=contact-1&page=15&pageSize=100`,
    );
    expect(fetchImpl.mock.calls.map((call) => call[0])).not.toContain(
      `${INTERNAL_BASE}/waybills?customerId=contact-1&page=16&pageSize=100`,
    );
  });

  it('bounds Pedidos scans when upstream waybills never finish paginating', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders') || input.includes('/sales-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }

      const page = Number(new URL(input).searchParams.get('page'));
      if (page > 15) throw new Error('Pedidos must not request waybill page 16');
      return internalJson({ items: [], pagination: { page, pageSize: 100, hasMore: true } });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&view=orders&page=1&scope=all'),
      envV2,
    );
    const body = await response.json() as { hasMore: boolean; results: Array<{ id: string }> };

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ hasMore: false, results: [] });
    expect(fetchImpl.mock.calls.map((call) => call[0])).toContain(
      `${INTERNAL_BASE}/waybills?customerId=contact-1&page=15&pageSize=100`,
    );
    expect(fetchImpl.mock.calls.map((call) => call[0])).not.toContain(
      `${INTERNAL_BASE}/waybills?customerId=contact-1&page=16&pageSize=100`,
    );
  });

  it('keeps sales orders and flags purchaseOrdersError when the PO fetch fails', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders')) {
        return internalJson({ error: { code: 'SERVICE_UNAVAILABLE', message: 'later' } }, 503);
      }
      if (input.includes('/waybills')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }
      return internalJson({
        items: [{
          id: 'so-1',
          docNumber: 'PV-26-008005',
          issueDate: '2026-07-14',
          dueDate: null,
          status: 'partial',
          rawStatus: 'processing',
          isDraft: false,
          approvedAt: null,
          customer: { id: 'contact-1', name: 'Acme' },
          projects: [],
          totalUnits: 5,
          deliveryCount: 0,
          internalStatus: 'in_process',
        }],
        pagination: { page: 1, pageSize: 10, hasMore: false },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&scope=all'),
      envV2,
    );
    const body = await response.json() as { purchaseOrdersError?: boolean; results: Array<{ id: string; purchaseOrders: unknown[] }> };

    expect(response.status).toBe(200);
    expect(body.purchaseOrdersError).toBe(true);
    expect(body.results[0].id).toBe('so-1');
    expect(body.results[0].purchaseOrders).toEqual([]);
  });

  it('keeps sales orders and flags waybillsError when the related waybill fetch fails', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/purchase-orders')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false } });
      }
      if (input.includes('/waybills')) {
        return internalJson({ error: { code: 'SERVICE_UNAVAILABLE', message: 'later' } }, 503);
      }
      return internalJson({
        items: [{
          id: 'so-1',
          docNumber: 'PV-26-008005',
          issueDate: '2026-07-14',
          dueDate: null,
          projects: [],
          totalUnits: 5,
          deliveryCount: 0,
          internalStatus: 'in_process',
        }],
        pagination: { page: 1, pageSize: 10, hasMore: false },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&scope=all'),
      envV2,
    );
    const body = await response.json() as {
      purchaseOrdersError?: boolean;
      waybillsError?: boolean;
      results: Array<{ id: string; waybills: unknown[] }>;
    };

    expect(response.status).toBe(200);
    expect(body.purchaseOrdersError).toBeUndefined();
    expect(body.waybillsError).toBe(true);
    expect(body.results[0].id).toBe('so-1');
    expect(body.results[0].waybills).toEqual([]);
  });

  it('maps waybills passing through workflowStatus, approvedAt and sourceOrder', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(internalJson({
      items: [{
        id: 'wb-1',
        docNumber: 'ALB-26-000123',
        issueDate: '2026-07-10',
        status: 'completed',
        rawStatus: 'delivered',
        approvedAt: '2026-07-11',
        workflowStatus: 'delivered',
        kind: 'material',
        notes: 'Dejar el material junto al cuadro eléctrico.',
        internalNotes: 'La foto de entrega es obligatoria.',
        attachments: [
          {
            id: 'attachment-1',
            name: 'entrega.jpg',
            url: 'https://cdn.example.com/entrega.jpg',
            mimeType: 'image/jpeg',
            thumbnailUrl: 'https://cdn.example.com/entrega-thumb.jpg',
            internalToken: 'must-not-leak',
          },
          {
            id: 'attachment-2',
            name: 'albaran-firmado.pdf',
            url: 'https://cdn.example.com/albaran-firmado.pdf',
            mimeType: 'application/pdf',
            thumbnailUrl: null,
          },
        ],
        customer: { id: 'contact-1', name: 'Acme' },
        projects: [],
        sourceOrder: { id: 'so-1', docNumber: 'PV-26-008005' },
      }],
      pagination: { page: 1, pageSize: 10, hasMore: false },
      readiness: 'ready',
    }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=waybills&page=1&scope=all'),
      envV2,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls[0][0]).toBe(
      `${INTERNAL_BASE}/waybills?customerId=contact-1&page=1&pageSize=10`,
    );
    expect(body).toEqual({
      type: 'waybills',
      scope: 'all',
      page: 1,
      pageSize: 10,
      hasMore: false,
      results: [{
        type: 'waybills',
        id: 'wb-1',
        documentNumber: 'ALB-26-000123',
        url: 'https://app.holded.com/sales/waybills#open:waybill-wb-1',
        issueDate: '2026-07-10',
        kind: 'material',
        workflowStatus: 'delivered',
        approvedAt: '2026-07-11',
        notes: 'Dejar el material junto al cuadro eléctrico.',
        internalNotes: 'La foto de entrega es obligatoria.',
        attachments: [
          {
            id: 'attachment-1',
            name: 'entrega.jpg',
            url: 'https://cdn.example.com/entrega.jpg',
            mimeType: 'image/jpeg',
            thumbnailUrl: 'https://cdn.example.com/entrega-thumb.jpg',
          },
          {
            id: 'attachment-2',
            name: 'albaran-firmado.pdf',
            url: 'https://cdn.example.com/albaran-firmado.pdf',
            mimeType: 'application/pdf',
            thumbnailUrl: null,
          },
        ],
        sourceOrder: { id: 'so-1', docNumber: 'PV-26-008005' },
        projects: [],
      }],
    });
  });

  it('returns only work waybills for the Partes de trabajo category before paginating', async () => {
    const waybill = (id: string, kind: string) => ({
      id,
      docNumber: `ALB-${id}`,
      kind,
      issueDate: '2026-07-10',
      workflowStatus: 'prepared',
      projects: [],
    });
    const fetchImpl = vi.fn().mockResolvedValue(internalJson({
      items: [
        waybill('material', 'material'),
        waybill('labour', 'labour'),
        waybill('mixed', 'mixed'),
        waybill('extra', 'extra'),
        waybill('refund', 'refund'),
        waybill('unclassified', 'unclassified'),
      ],
      pagination: { page: 1, pageSize: 100, hasMore: false },
    }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=waybills&category=work&page=1&scope=all'),
      envV2,
    );
    const body = await response.json() as { results: Array<{ id: string }> };

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls[0][0]).toBe(
      `${INTERNAL_BASE}/waybills?customerId=contact-1&page=1&pageSize=100`,
    );
    expect(body.results.map((item) => item.id)).toEqual(['labour', 'mixed', 'extra', 'unclassified']);
  });

  it('keeps fetching category results after the relation-loader page limit', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      const page = Number(new URL(input).searchParams.get('page'));
      const isEleventhPage = page === 11;
      return internalJson({
        items: [{
          id: isEleventhPage ? 'labour-after-1000' : `material-${page}`,
          docNumber: isEleventhPage ? 'ALB-TRABAJO-1001' : `ALB-MATERIAL-${page}`,
          kind: isEleventhPage ? 'labour' : 'material',
          issueDate: '2026-07-10',
          workflowStatus: 'prepared',
          projects: [],
        }],
        pagination: { page, pageSize: 100, hasMore: !isEleventhPage },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=waybills&category=work&page=1&scope=all'),
      envV2,
    );
    const body = await response.json() as { results: Array<{ id: string }>; hasMore: boolean };

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls.filter(([input]) => input.includes('/waybills?'))).toHaveLength(11);
    expect(body.results.map((item) => item.id)).toEqual(['labour-after-1000']);
    expect(body.hasMore).toBe(false);
  });

  it('bounds category scans when upstream pagination does not terminate', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      const page = Number(new URL(input).searchParams.get('page'));
      return internalJson({
        items: [{
          id: `material-${page}`,
          docNumber: `ALB-MATERIAL-${page}`,
          kind: 'material',
          issueDate: '2026-07-10',
          workflowStatus: 'prepared',
          projects: [],
        }],
        pagination: { page, pageSize: 100, hasMore: true },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=waybills&category=work&page=10000&scope=all'),
      envV2,
    );
    const body = await response.json() as { results: Array<{ id: string }>; hasMore: boolean };

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls.filter(([input]) => input.includes('/waybills?'))).toHaveLength(40);
    expect(body.results).toEqual([]);
    expect(body.hasMore).toBe(false);
  });

  it('includes material, returns, and unclassified waybills in the Almacén category', async () => {
    const waybill = (id: string, kind: string) => ({
      id,
      docNumber: `ALB-${id}`,
      kind,
      issueDate: '2026-07-10',
      workflowStatus: 'prepared',
      projects: [],
    });
    const fetchImpl = vi.fn().mockResolvedValue(internalJson({
      items: [
        waybill('labour', 'labour'),
        waybill('material', 'material'),
        waybill('refund', 'refund'),
        waybill('unclassified', 'unclassified'),
      ],
      pagination: { page: 1, pageSize: 100, hasMore: false },
    }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=waybills&category=warehouse&page=1&scope=all'),
      envV2,
    );
    const body = await response.json() as { results: Array<{ id: string }> };

    expect(response.status).toBe(200);
    expect(body.results.map((item) => item.id)).toEqual(['material', 'refund', 'unclassified']);
  });

  it('maps estimates through the cursor model with total, currency and displayStatus', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(internalJson({
      items: [{
        id: 'est-1',
        docNumber: 'PRE-26-000045',
        issueDate: '2026-07-01',
        dueDate: null,
        subtotal: 100,
        tax: 21,
        total: 121,
        currency: 'EUR',
        customer: { id: 'contact-1', name: 'Acme' },
        projects: [],
        status: 'pending',
        rawStatus: 'sent',
        displayStatus: 'sent',
        sentAt: '2026-07-01T11:30:00Z',
        notes: 'Incluye transporte.',
        internalNotes: 'Revisar margen antes de aceptar.',
        attachments: [],
        freshness: 'live',
        syncPending: false,
      }],
      hasMore: true,
      nextCursor: 'cursor-2',
    }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=estimates&scope=all&cursor=cursor-1'),
      envV2,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls[0][0]).toBe(
      `${INTERNAL_BASE}/estimates?customerId=contact-1&cursor=cursor-1&limit=10`,
    );
    expect(body).toEqual({
      type: 'estimates',
      scope: 'all',
      hasMore: true,
      nextCursor: 'cursor-2',
      results: [{
        type: 'estimates',
        id: 'est-1',
        documentNumber: 'PRE-26-000045',
        url: 'https://app.holded.com/sales/estimates#open:estimate-est-1',
        issueDate: '2026-07-01',
        sentAt: '2026-07-01T11:30:00Z',
        dueDate: null,
        displayStatus: 'sent',
        total: 121,
        currency: 'EUR',
        notes: 'Incluye transporte.',
        internalNotes: 'Revisar margen antes de aceptar.',
        attachments: [],
        projects: [],
      }],
    });
  });

  it('maps invoices for the card-linked customer and project with amounts and source relationships', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(internalJson({
      items: [{
        id: 'invoice-1',
        docNumber: 'F-26-000321',
        issueDate: '2026-07-15',
        dueDate: '2026-08-15',
        accountingDate: '2026-07-15',
        forecastDate: '2026-08-15',
        customer: { id: 'contact-1', name: 'Acme' },
        projects: [
          { id: 'project-1', name: 'Obra Norte', color: '#4bce97' },
          { id: 'project-2', name: 'Ampliación', color: null },
        ],
        rawStatus: 'paid',
        isDraft: false,
        approvedAt: '2026-07-15T09:00:00Z',
        lifecycleStatus: 'issued',
        collectionStatus: 'partial',
        isOverdue: false,
        displayStatus: 'partial',
        amounts: {
          subtotal: '1000.00',
          tax: '210.00',
          total: '1210.00',
          paid: '210.00',
          pending: '1000.00',
          refunded: '0.00',
          currency: 'EUR',
        },
        paymentMethodId: null,
        siiStatus: null,
        verifactuStatus: null,
        description: 'Trabajo finalizado.',
        internalNotes: 'Pendiente comprobar el cobro.',
        attachments: [],
        sourceDocuments: [
          { type: 'waybill', id: 'wb-1', docNumber: 'ALB-26-000123' },
          { type: 'salesorder', id: 'so-1', docNumber: 'PV-26-008005' },
        ],
      }],
      pagination: { page: 2, pageSize: 10, hasMore: true },
      readiness: 'ready',
    }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=invoices&page=2&scope=matched&projectId=project-1'),
      envV2,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls[0][0]).toBe(
      `${INTERNAL_BASE}/invoices?customerId=contact-1&projectId=project-1&page=2&pageSize=10`,
    );
    expect(body).toEqual({
      type: 'invoices',
      scope: 'matched',
      page: 2,
      pageSize: 10,
      hasMore: true,
      results: [{
        type: 'invoices',
        id: 'invoice-1',
        documentNumber: 'F-26-000321',
        url: 'https://app.holded.com/sales/revenue#open:invoice-invoice-1',
        issueDate: '2026-07-15',
        approvedAt: '2026-07-15T09:00:00Z',
        dueDate: '2026-08-15',
        lifecycleStatus: 'issued',
        collectionStatus: 'partial',
        isOverdue: false,
        displayStatus: 'partial',
        amounts: {
          subtotal: '1000.00',
          tax: '210.00',
          total: '1210.00',
          paid: '210.00',
          pending: '1000.00',
          refunded: '0.00',
          currency: 'EUR',
        },
        projects: [
          { id: 'project-1', name: 'Obra Norte', color: '#4bce97' },
          { id: 'project-2', name: 'Ampliación', color: null },
        ],
        notes: 'Trabajo finalizado.',
        internalNotes: 'Pendiente comprobar el cobro.',
        attachments: [],
        sourceDocuments: [
          { type: 'waybill', id: 'wb-1', docNumber: 'ALB-26-000123' },
          { type: 'salesorder', id: 'so-1', docNumber: 'PV-26-008005' },
        ],
      }],
    });
  });

  it('omits projectId in the "all" scope and rejects an unknown scope', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(internalJson({ items: [], pagination: { hasMore: false }, readiness: 'ready' }));
    vi.stubGlobal('fetch', fetchImpl);

    await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&scope=all&projectId=project-1'),
      envV2,
    );
    expect(fetchImpl.mock.calls[0][0]).toBe(`${INTERNAL_BASE}/sales-orders?customerId=contact-1&page=1&pageSize=10`);

    const bad = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&scope=weird'),
      envV2,
    );
    expect(bad.status).toBe(400);
  });

  it('returns 503 DATA_NOT_READY when the internal API is still syncing', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      internalJson({ error: { code: 'DATA_NOT_READY', message: 'sync in progress' } }, 503),
    );
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders'),
      envV2,
    );
    const body = await response.json() as { error: { code: string } };

    expect(response.status).toBe(503);
    expect(body.error.code).toBe('DATA_NOT_READY');
  });

  it('treats a non-ready readiness flag as DATA_NOT_READY', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      internalJson({ items: [], pagination: { hasMore: false }, readiness: 'pending' }),
    );
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders'),
      envV2,
    );

    expect(response.status).toBe(503);
    expect((await response.json() as { error: { code: string } }).error.code).toBe('DATA_NOT_READY');
  });

  it('returns a config error without leaking the key when the internal API rejects auth', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      internalJson({ error: { code: 'UNAUTHORIZED', message: 'bad key' } }, 401),
    );
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders'),
      envV2,
    );
    const raw = await response.text();

    expect(response.status).toBe(500);
    expect(raw).not.toContain('efk_test');
    expect(JSON.parse(raw).error.code).toBe('CONFIG');
  });

  it('proxies internal contact detail through /v2/contacts/:id', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(internalJson({
      id: 'contact-1',
      name: 'Acme',
      customFields: [{ field: 'trello', value: 'Aviso' }],
      shippingAddresses: [],
    }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/contacts/contact-1'),
      envV2,
    );
    const body = await response.json() as { id: string; customFields: unknown[] };

    expect(response.status).toBe(200);
    expect(fetchImpl.mock.calls[0][0]).toBe(`${INTERNAL_BASE}/contacts/contact-1`);
    expect(body).toMatchObject({ id: 'contact-1', customFields: [{ field: 'trello', value: 'Aviso' }] });
  });

  it('creates a contact through the internal API forwarding the idempotency key', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(internalJson({ id: 'contact-9', name: 'Nuevo' }, 201));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/contacts?idempotencyKey=idem-1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Nuevo', code: 'B1' }),
      }),
      envV2,
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(fetchImpl.mock.calls[0][0]).toBe(`${INTERNAL_BASE}/contacts`);
    const init = fetchImpl.mock.calls[0][1];
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer efk_test', 'Idempotency-Key': 'idem-1' });
    expect(JSON.parse(init.body)).toEqual({ name: 'Nuevo', code: 'B1' });
    expect(body).toEqual({ id: 'contact-9', name: 'Nuevo' });
  });

  it('appends a shipping address through the internal API', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(internalJson({ contactId: 'contact-9', address: { name: 'Obra' } }, 201));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/contacts/contact-9/shipping-addresses?idempotencyKey=idem-2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Obra', address: 'Calle 1' }),
      }),
      envV2,
    );

    expect(response.status).toBe(201);
    expect(fetchImpl.mock.calls[0][0]).toBe(`${INTERNAL_BASE}/contacts/contact-9/shipping-addresses`);
    expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ 'Idempotency-Key': 'idem-2' });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ name: 'Obra', address: 'Calle 1' });
  });

  it('surfaces the internal validation detail on a failed create', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      internalJson({ error: { code: 'INVALID_REQUEST', message: 'code already used' } }, 400),
    );
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'X' }),
      }),
      envV2,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'code already used' });
  });

  function createProjectRequest(body: unknown, query = '?idempotencyKey=idem-p1'): Request {
    return new Request(`https://proxy.test/v2/projects${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  it('creates a project through the internal API with only name and contactId (AC-9)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(internalJson({
      id: 'project-9',
      name: 'Obra Nueva',
      key: 'OBR9',
      description: '',
      contactId: 'contact-1',
      contactName: 'Cliente Uno',
      status: null,
      archived: false,
      billable: true,
      startDate: null,
      dueDate: null,
      deletedAt: null,
    }, 201));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      createProjectRequest({ name: '  Obra Nueva ', contactId: 'contact-1', extra: 'dropped' }),
      envV2,
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: 'project-9', name: 'Obra Nueva', contactName: 'Cliente Uno', key: 'OBR9' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe(`${INTERNAL_BASE}/projects`);
    const init = fetchImpl.mock.calls[0][1];
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer efk_test', 'Idempotency-Key': 'idem-p1' });
    // platform's CreateProject has additionalProperties: false.
    expect(JSON.parse(init.body)).toEqual({ name: 'Obra Nueva', contactId: 'contact-1' });
  });

  it.each([
    ['no name', { contactId: 'contact-1' }],
    ['a blank name', { name: '   ', contactId: 'contact-1' }],
    ['a name that is not text', { name: 42, contactId: 'contact-1' }],
    ['no contactId', { name: 'Obra' }],
    ['a blank contactId', { name: 'Obra', contactId: ' ' }],
    ['a contactId that is not text', { name: 'Obra', contactId: 7 }],
    ['a body that is not an object', ['Obra', 'contact-1']],
    ['malformed JSON', '{"name":'],
  ])('rejects a project with %s with 400 without calling the internal API (AC-9)', async (_name, body) => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(createProjectRequest(body), envV2);

    expect(response.status).toBe(400);
    expect(typeof (await response.json() as { error: unknown }).error).toBe('string');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [400, { error: { code: 'INVALID_REQUEST', message: 'contactId is not a live contact' } }, 400, 'contactId is not a live contact'],
    [409, { error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Key reused' } }, 409, 'La operación ya se procesó o está en curso.'],
    [502, { error: { code: 'WRITE_VERIFICATION_FAILED', message: 'Holded could not confirm the project' } }, 502, 'Holded could not confirm the project'],
  ])('forwards an internal API %s on project creation like contact creation (AC-9)', async (status, upstream, expectedStatus, expectedError) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(internalJson(upstream, status)));

    const response = await worker.fetch(createProjectRequest({ name: 'Obra', contactId: 'contact-1' }), envV2);

    expect(response.status).toBe(expectedStatus);
    expect(await response.json()).toEqual({ error: expectedError });
  });
});

describe('Worker access control (Trello Power-Up JWT)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const protectedRequests: Array<[string, () => Request]> = [
    ['GET /contacts/search', () => new Request('https://proxy.test/contacts/search?q=Acme')],
    ['GET /projects/search', () => new Request('https://proxy.test/projects/search?q=Obra')],
    ['GET /v2/documents/search', () => new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=waybills')],
    ['GET attachment list', () => new Request('https://proxy.test/v2/documents/waybills/doc-1/attachments')],
    ['GET /v2/contacts/:id', () => new Request('https://proxy.test/v2/contacts/contact-1')],
    ['POST /v2/contacts', () => new Request('https://proxy.test/v2/contacts?idempotencyKey=idem-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'X' }),
    })],
    ['POST /v2/projects', () => new Request('https://proxy.test/v2/projects?idempotencyKey=idem-p1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Obra', contactId: 'contact-1' }),
    })],
    ['POST shipping address', () => new Request('https://proxy.test/v2/contacts/contact-1/shipping-addresses?idempotencyKey=idem-2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Obra' }),
    })],
    ['POST /v2/reports', () => new Request('https://proxy.test/v2/reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: 'contact-1', email: ['a@example.com'] }),
    })],
    ['unknown route', () => new Request('https://proxy.test/holded/contacts')],
  ];

  function withAuthorization(request: Request, value: string): Request {
    const headers = new Headers(request.headers);
    headers.set('Authorization', value);
    return new Request(request, { headers });
  }

  it.each(protectedRequests)('rejects %s without a JWT and never calls upstream', async (_name, build) => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);

    const response = await rawWorker.fetch(build(), env);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(protectedRequests)('rejects %s with an invalid JWT and never calls upstream', async (_name, build) => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const otherSigner = await createTrelloSigner();
    const now = nowSeconds();
    const invalidTokens = [
      await otherSigner.sign(trelloClaims(now)),
      await trelloSigner.sign(trelloClaims(now, { iss: 'someone' })),
      await trelloSigner.sign(trelloClaims(now, { exp: now - 120, iat: now - 1000 })),
      await trelloSigner.sign(trelloClaims(now, { idPlugin: '5e66784c606cb1160a8f5dc0' })),
      'not-a-jwt',
    ];

    for (const token of invalidTokens) {
      const response = await rawWorker.fetch(withAuthorization(build(), `Bearer ${token}`), env);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: { code: 'UNAUTHORIZED' } });
    }
    const basic = await rawWorker.fetch(withAuthorization(build(), `Basic ${validJwt}`), env);
    expect(basic.status).toBe(401);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('answers with a valid JWT as before', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(internalJson({ items: [] }));
    vi.stubGlobal('fetch', fetchImpl);

    const response = await rawWorker.fetch(
      withAuthorization(new Request('https://proxy.test/contacts/search?q=Acme'), `Bearer ${validJwt}`),
      env,
    );

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('answers preflight requests without a JWT', async () => {
    const response = await rawWorker.fetch(new Request('https://proxy.test/contacts/search', { method: 'OPTIONS' }), env);

    expect(response.status).toBe(204);
  });
});

describe('Worker CORS', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function preflight(origin: string): Request {
    return new Request('https://proxy.test/v2/documents/search', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });
  }

  it('allows the Power-Up origin to send Authorization and Content-Type in a preflight', async () => {
    const response = await rawWorker.fetch(preflight(ALLOWED_ORIGIN), env);

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(ALLOWED_ORIGIN);
    expect(response.headers.get('Access-Control-Allow-Headers')).toBe('Authorization, Content-Type');
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');
    expect(response.headers.get('Vary')).toBe('Origin');
  });

  it('gives no Access-Control-Allow-Origin to a preflight from another origin', async () => {
    for (const origin of ['https://example.com', 'https://evil.trello-link-holded-power-up.pages.dev', 'null']) {
      const response = await rawWorker.fetch(preflight(origin), env);

      expect(response.headers.get('Access-Control-Allow-Origin'), origin).toBeNull();
      expect(response.headers.get('Vary')).toBe('Origin');
    }
  });

  it('returns the allowed origin on a GET from the Power-Up and nothing for another origin', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => internalJson({ items: [] })));

    const allowed = await worker.fetch(
      new Request('https://proxy.test/contacts/search?q=Acme', { headers: { Origin: ALLOWED_ORIGIN } }),
      env,
    );
    const other = await worker.fetch(
      new Request('https://proxy.test/contacts/search?q=Acme', { headers: { Origin: 'https://example.com' } }),
      env,
    );
    const noOrigin = await worker.fetch(new Request('https://proxy.test/contacts/search?q=Acme'), env);

    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(ALLOWED_ORIGIN);
    expect(allowed.headers.get('Vary')).toBe('Origin');
    expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(noOrigin.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('lets the Power-Up read a 401 so it can retry with a new JWT', async () => {
    const response = await rawWorker.fetch(
      new Request('https://proxy.test/contacts/search?q=Acme', { headers: { Origin: ALLOWED_ORIGIN } }),
      env,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(ALLOWED_ORIGIN);
  });

  it('gives no Access-Control-Allow-Origin when ALLOWED_ORIGIN is not configured', async () => {
    const response = await rawWorker.fetch(preflight(ALLOWED_ORIGIN), { ...env, ALLOWED_ORIGIN: undefined });

    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('Worker signed attachment URLs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const documentId = 'abcdef0123456789abcdef01';
  const attachmentId = 'foto final.jpg';
  const parts = { type: 'waybills', documentId, attachmentId };

  function binaryUrl(id = attachmentId): URL {
    return new URL(`https://proxy.test/v2/documents/waybills/${documentId}/attachments/${encodeURIComponent(id)}`);
  }

  function imageResponse(): Response {
    return new Response('image-body', { headers: { 'Content-Type': 'image/jpeg' } });
  }

  async function listedUrl(): Promise<URL> {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(internalJson({
      items: [{
        id: attachmentId,
        name: attachmentId,
        contentType: 'image/jpeg',
        downloadUrl: `${INTERNAL_BASE}/waybills/${documentId}/attachments/${encodeURIComponent(attachmentId)}`,
      }],
      hasMore: false,
      nextCursor: null,
    })));
    const response = await worker.fetch(
      new Request(`https://proxy.test/v2/documents/waybills/${documentId}/attachments`),
      env,
    );
    const body = await response.json();
    vi.unstubAllGlobals();
    return new URL(body.items[0].url, 'https://proxy.test');
  }

  it('lists binary URLs with exp 15 minutes ahead and a signature the binary accepts', async () => {
    const before = nowSeconds();
    const url = await listedUrl();
    const exp = Number(url.searchParams.get('exp'));

    expect(exp).toBeGreaterThanOrEqual(before + 900);
    expect(exp).toBeLessThanOrEqual(nowSeconds() + 900);
    expect(url.searchParams.get('sig')).toBe(await signAttachmentUrl(env.ATTACHMENT_URL_SECRET, { ...parts, exp }));

    const fetchImpl = vi.fn().mockResolvedValue(imageResponse());
    vi.stubGlobal('fetch', fetchImpl);
    // <img> and <a> send no Authorization header.
    const response = await rawWorker.fetch(new Request(url), env);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('image-body');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects an altered signature, another attachment, a moved exp or a missing signature with 403', async () => {
    const valid = await signAttachment(binaryUrl(), parts);
    const sig = valid.searchParams.get('sig')!;
    const exp = valid.searchParams.get('exp')!;

    const alteredSig = new URL(valid);
    // Change the first character: the last one of a 43-character base64url value carries padding bits.
    alteredSig.searchParams.set('sig', `${sig.startsWith('A') ? 'B' : 'A'}${sig.slice(1)}`);
    const otherAttachment = binaryUrl('otra foto.jpg');
    otherAttachment.search = valid.search;
    const otherDocument = new URL(valid.toString().replace(documentId, 'fedcba9876543210fedcba98'));
    const otherType = new URL(valid.toString().replace('/waybills/', '/invoices/'));
    const extendedExp = new URL(valid);
    extendedExp.searchParams.set('exp', String(Number(exp) + 3600));
    const noSig = new URL(valid);
    noSig.searchParams.delete('sig');
    const noExp = new URL(valid);
    noExp.searchParams.delete('exp');
    const textExp = new URL(valid);
    textExp.searchParams.set('exp', `${exp}.0`);
    const zeroPaddedExp = new URL(valid);
    zeroPaddedExp.searchParams.set('exp', `0${exp}`);

    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    for (const url of [alteredSig, otherAttachment, otherDocument, otherType, extendedExp, noSig, noExp, textExp, zeroPaddedExp, binaryUrl()]) {
      const response = await rawWorker.fetch(new Request(url), env);
      expect(response.status, url.toString()).toBe(403);
      expect((await response.json()).error.code).toBe('FORBIDDEN');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects an expired signed URL with 403', async () => {
    const expired = await signAttachment(binaryUrl(), parts, nowSeconds() - 1);
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);

    const response = await rawWorker.fetch(new Request(expired), env);

    expect(response.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not let a valid signature reach another resource through source', async () => {
    const url = await signAttachment(binaryUrl(), parts);
    url.searchParams.set('source', `${INTERNAL_BASE}/waybills/${documentId}/attachments/${encodeURIComponent('otra foto.jpg')}`);
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);

    const response = await rawWorker.fetch(new Request(url), env);

    expect(response.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('answers 500 CONFIG without ATTACHMENT_URL_SECRET and never calls upstream', async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    const unsigned = { ...env, ATTACHMENT_URL_SECRET: undefined };

    const list = await worker.fetch(
      new Request(`https://proxy.test/v2/documents/waybills/${documentId}/attachments`),
      unsigned,
    );
    const binary = await rawWorker.fetch(new Request(await signAttachment(binaryUrl(), parts)), unsigned);

    expect(list.status).toBe(500);
    expect((await list.json()).error.code).toBe('CONFIG');
    expect(binary.status).toBe(500);
    expect((await binary.json()).error.code).toBe('CONFIG');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('Worker document creation metadata (createdBy from the lists)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function waybill(id: string, extra: Record<string, unknown> = {}) {
    return {
      id,
      docNumber: `ALB-${id}`,
      issueDate: '2026-08-18',
      kind: 'labour',
      workflowStatus: 'delivered',
      customer: { id: 'contact-1', name: 'Acme' },
      projects: [],
      ...extra,
    };
  }

  function salesOrder(id: string, extra: Record<string, unknown> = {}) {
    return {
      id,
      docNumber: `PV-${id}`,
      issueDate: '2026-08-18',
      status: 'pending',
      customer: { id: 'contact-1', name: 'Acme' },
      projects: [],
      totalUnits: 1,
      internalStatus: 'requested',
      ...extra,
    };
  }

  function eventCalls(fetchImpl: ReturnType<typeof vi.fn>): string[] {
    return fetchImpl.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('/events'));
  }

  it('asks for no events when every listed waybill already has createdBy, even without createdAt', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/events')) return internalJson({ items: [] });
      return internalJson({
        items: [waybill('wb-1', { createdBy: 'Marta Ferrer' }), waybill('wb-2', { kind: 'mixed', createdBy: 'Joan Ferrer' })],
        pagination: { page: 1, pageSize: 100, hasMore: false },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=waybills&category=work&page=1&scope=all'),
      envV2,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(eventCalls(fetchImpl)).toEqual([]);
    expect(body.results.map((item: { createdBy?: string }) => item.createdBy)).toEqual(['Marta Ferrer', 'Joan Ferrer']);
    expect(body.results[0]).not.toHaveProperty('createdAt');
  });

  it('asks for the events of exactly the sales order without createdBy', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/events')) {
        return internalJson({
          items: [{ type: 'document.created', occurredAt: '2026-08-18T13:25:44.078Z', user: { name: 'Creador PV' } }],
        });
      }
      if (input.includes('/purchase-orders') || input.includes('/waybills')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false }, readiness: 'ready' });
      }
      return internalJson({
        items: [
          salesOrder('so-listed', { createdBy: 'Ya en la lista' }),
          salesOrder('so-missing'),
          salesOrder('so-null', { createdBy: null }),
        ],
        pagination: { page: 1, pageSize: 10, hasMore: false },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&page=1&scope=all'),
      envV2,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(eventCalls(fetchImpl)).toEqual([
      `${INTERNAL_BASE}/documents/sales-order/so-missing/events?limit=50`,
      `${INTERNAL_BASE}/documents/sales-order/so-null/events?limit=50`,
    ]);
    expect(body.results.map((item: { id: string; createdBy?: string }) => [item.id, item.createdBy])).toEqual([
      ['so-listed', 'Ya en la lista'],
      ['so-missing', 'Creador PV'],
      ['so-null', 'Creador PV'],
    ]);
  });

  it('asks for one events call for a single sales order without createdBy', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/events')) return internalJson({ items: [] });
      if (input.includes('/purchase-orders') || input.includes('/waybills')) {
        return internalJson({ items: [], pagination: { page: 1, pageSize: 100, hasMore: false }, readiness: 'ready' });
      }
      return internalJson({
        items: [salesOrder('so-1')],
        pagination: { page: 1, pageSize: 10, hasMore: false },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&page=1&scope=all'),
      envV2,
    );

    expect(eventCalls(fetchImpl)).toHaveLength(1);
  });

  it('skips events for related purchase orders and waybills that bring createdBy', async () => {
    const fetchImpl = vi.fn(async (input: string) => {
      if (input.includes('/events')) return internalJson({ items: [] });
      if (input.includes('/purchase-orders')) {
        return internalJson({
          items: [{ id: 'po-1', docNumber: 'PC-1', issueDate: '2026-08-18', sourceOrder: { id: 'so-1', docNumber: 'PV-so-1' }, createdBy: 'Compras' }],
          pagination: { page: 1, pageSize: 100, hasMore: false },
          readiness: 'ready',
        });
      }
      if (input.includes('/waybills')) {
        return internalJson({
          items: [waybill('wb-1', { kind: 'material', sourceOrder: { id: 'so-1', docNumber: 'PV-so-1' }, createdBy: 'Almacén' })],
          pagination: { page: 1, pageSize: 100, hasMore: false },
          readiness: 'ready',
        });
      }
      return internalJson({
        items: [salesOrder('so-1', { createdBy: 'Ventas' })],
        pagination: { page: 1, pageSize: 10, hasMore: false },
        readiness: 'ready',
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const response = await worker.fetch(
      new Request('https://proxy.test/v2/documents/search?contactId=contact-1&type=sales-orders&page=1&scope=all'),
      envV2,
    );

    expect(response.status).toBe(200);
    expect(eventCalls(fetchImpl)).toEqual([]);
  });
});
