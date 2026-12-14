import { createProject, searchContacts } from '../holded-api';
import { createSubmissionKeyer } from '../idempotency';
import { createParentJwtSource } from '../proxy-auth';
import type { HoldedContact, HoldedProject } from '../types';

// Embedded in the card-back section (create-project.html?embedded=1), which owns the
// Trello context. The section passes the searched name and the card's customer in the
// URL and the proxy JWT by postMessage; this frame only creates the project and hands
// it back, and the section links it through the search-project popup.
const params = new URLSearchParams(window.location.search);
const proxyAuth = createParentJwtSource();
const submissionKeyer = createSubmissionKeyer();
const NAME_MAX_LENGTH = 200;

if ('ResizeObserver' in window) {
  // Let the card-back size the frame to the form (results and errors change it).
  new ResizeObserver(() => {
    window.parent.postMessage(
      { type: 'holded:project-form-height', height: document.body.getBoundingClientRect().height },
      window.location.origin,
    );
  }).observe(document.body);
}

const nameInput = document.getElementById('name') as HTMLInputElement;
const nameHint = document.getElementById('name-hint') as HTMLDivElement;
const contactSelected = document.getElementById('contact-selected') as HTMLDivElement;
const contactAvatar = document.getElementById('contact-avatar') as HTMLSpanElement;
const contactSelectedName = document.getElementById('contact-selected-name') as HTMLSpanElement;
const contactChange = document.getElementById('contact-change') as HTMLButtonElement;
const contactPicker = document.getElementById('contact-picker') as HTMLDivElement;
const contactSearch = document.getElementById('contact-search') as HTMLInputElement;
const contactResults = document.getElementById('contact-results') as HTMLDivElement;
const submitBtn = document.getElementById('submit-btn') as HTMLButtonElement;
const linkRetryBtn = document.getElementById('link-retry-btn') as HTMLButtonElement;
const errorMsg = document.getElementById('error-msg') as HTMLDivElement;

interface SelectedContact {
  id: string;
  name: string;
}

let selected: SelectedContact | null = null;
let submitting = false;
let created = false;
// The project Holded already created: retries hand this one over again, never a new POST.
let createdProject: HoldedProject | null = null;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let searchSeq = 0;

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).map((word) => word[0]).slice(0, 2).join('').toUpperCase();
}

function trimmedName(): string {
  return nameInput.value.trim();
}

function nameIsValid(): boolean {
  const length = trimmedName().length;
  return length >= 1 && length <= NAME_MAX_LENGTH;
}

function updateSubmitState() {
  const tooLong = trimmedName().length > NAME_MAX_LENGTH;
  nameHint.hidden = !tooLong;
  nameInput.classList.toggle('invalid', tooLong);
  submitBtn.disabled = submitting || created || !nameIsValid() || !selected;
}

function hideError() {
  errorMsg.hidden = true;
  errorMsg.textContent = '';
}

function setBusy(busy: boolean) {
  nameInput.readOnly = busy;
  contactChange.disabled = busy;
  contactSearch.disabled = busy;
}

function showSelectedContact(contact: SelectedContact) {
  selected = contact;
  contactAvatar.textContent = initials(contact.name);
  contactSelectedName.textContent = contact.name;
  contactSelected.hidden = false;
  contactPicker.hidden = true;
  updateSubmitState();
}

function showContactPicker() {
  selected = null;
  searchSeq += 1;
  clearTimeout(searchTimer);
  contactSearch.value = '';
  contactResults.replaceChildren();
  contactSelected.hidden = true;
  contactPicker.hidden = false;
  updateSubmitState();
}

function resultsState(text: string, className = 'results-state'): HTMLDivElement {
  const state = document.createElement('div');
  state.className = className;
  state.textContent = text;
  return state;
}

// CRM values go in as text (textContent), never as HTML.
function contactResult(contact: HoldedContact): HTMLButtonElement {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'result-item';
  const avatar = document.createElement('span');
  avatar.className = 'result-avatar';
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = initials(contact.name);
  const info = document.createElement('span');
  info.className = 'result-info';
  const name = document.createElement('div');
  name.className = 'result-name';
  name.textContent = contact.name;
  info.append(name);
  const subtitle = [contact.code, contact.email].filter(Boolean).join(' · ');
  if (subtitle) {
    const sub = document.createElement('div');
    sub.className = 'result-sub';
    sub.textContent = subtitle;
    info.append(sub);
  }
  item.append(avatar, info);
  item.addEventListener('click', () => {
    hideError();
    showSelectedContact({ id: contact.id, name: contact.name });
  });
  return item;
}

async function searchCustomers() {
  const query = contactSearch.value.trim();
  const seq = ++searchSeq;
  if (!query) {
    contactResults.replaceChildren();
    return;
  }
  contactResults.replaceChildren(resultsState('Buscando...'));
  try {
    const { results } = await searchContacts(proxyAuth, query);
    if (seq !== searchSeq) return;
    contactResults.replaceChildren(
      ...(results.length ? results.map(contactResult) : [resultsState('No se encontraron clientes.')]),
    );
  } catch (err) {
    if (seq !== searchSeq) return;
    const state = resultsState((err as Error).message || 'No se pudo buscar.', 'results-state error');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'retry-btn';
    retry.textContent = 'Reintentar';
    retry.addEventListener('click', () => { void searchCustomers(); });
    state.append(retry);
    contactResults.replaceChildren(state);
  }
}

async function submit() {
  if (submitting || created || !nameIsValid() || !selected) return;
  const customer = selected;
  const payload = { name: trimmedName(), contactId: customer.id };

  submitting = true;
  hideError();
  setBusy(true);
  submitBtn.textContent = 'Creando...';
  updateSubmitState();
  try {
    // Same key while name and customer stay the same, so a retry never creates twice.
    const project = await createProject(proxyAuth, payload, submissionKeyer.keyFor(JSON.stringify(payload)));
    submissionKeyer.reset();
    created = true;
    createdProject = {
      id: project.id,
      name: project.name || payload.name,
      contactName: project.contactName || customer.name,
      key: project.key ?? null,
    };
    handOverCreatedProject(submitBtn);
  } catch (err) {
    errorMsg.textContent = (err as Error).message;
    errorMsg.hidden = false;
    submitBtn.textContent = 'Crear';
    setBusy(false);
  } finally {
    submitting = false;
    updateSubmitState();
  }
}

/** The card-back saves it and links it through a popup anchored under `anchor`. */
function handOverCreatedProject(anchor: HTMLElement) {
  const rect = anchor.getBoundingClientRect();
  window.parent.postMessage(
    { type: 'holded:project-created', project: createdProject, anchor: { x: rect.left, y: rect.bottom } },
    window.location.origin,
  );
}

// The card-back could not save the created project (Trello refused): offer a retry
// of that hand-over only. «Crear» stays hidden so nothing is created twice.
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window.parent || event.origin !== window.location.origin) return;
  const data = event.data as { type?: unknown; message?: unknown } | null;
  if (!createdProject || data?.type !== 'holded:project-link-error') return;
  errorMsg.textContent = typeof data.message === 'string' && data.message
    ? data.message
    : 'No se pudo vincular el proyecto creado.';
  errorMsg.hidden = false;
  submitBtn.hidden = true;
  linkRetryBtn.hidden = false;
  linkRetryBtn.disabled = false;
});

linkRetryBtn.addEventListener('click', () => {
  if (!createdProject || linkRetryBtn.disabled) return;
  linkRetryBtn.disabled = true;
  hideError();
  handOverCreatedProject(linkRetryBtn);
});

nameInput.addEventListener('input', () => {
  hideError();
  updateSubmitState();
});
nameInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  void submit();
});
contactChange.addEventListener('click', () => {
  hideError();
  showContactPicker();
  contactSearch.focus();
});
contactSearch.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { void searchCustomers(); }, 300);
});
submitBtn.addEventListener('click', () => { void submit(); });

nameInput.value = params.get('name') || '';
const cardContactId = (params.get('contactId') || '').trim();
if (cardContactId) {
  showSelectedContact({ id: cardContactId, name: params.get('contactName') || '' });
} else {
  showContactPicker();
}
updateSubmitState();
