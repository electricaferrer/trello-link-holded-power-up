import { searchProjects } from '../holded-api';
import { getCardData, setCardData } from '../storage';
import { syncDescriptionSection } from '../description-tags';
import { updateCardDescription } from '../trello-api';
import { TRELLO_APP_KEY } from '../config';
import { getPendingProject, removePendingProject } from '../pending-project';
import type { HoldedProject, TrelloContext } from '../types';

const t = window.TrelloPowerUp.iframe({ appKey: TRELLO_APP_KEY, appName: 'Holded' }) as unknown as TrelloContext;
const searchInput = document.getElementById('search') as HTMLInputElement;
const resultsDiv = document.getElementById('results') as HTMLDivElement;

let debounceTimer: ReturnType<typeof setTimeout>;
const linksCreatedProject = new URLSearchParams(window.location.search).get('created') === '1';
// The project created in the card section that this popup links (?created=1).
let createdProject: HoldedProject | null = null;
// With ?created=1, true only once a successful read found no pending project.
let pendingProjectChecked = false;

function renderResults(projects: HoldedProject[], query: string) {
  if (!query) {
    resultsDiv.innerHTML = '<div class="empty">Busca un proyecto por nombre</div>';
    addCreateButton();
    return;
  }

  if (projects.length === 0) {
    resultsDiv.innerHTML = '<div class="empty">No se encontraron proyectos.</div>';
    addCreateButton();
    return;
  }
  // CRM values go in as text (textContent, dataset), never as HTML.
  resultsDiv.replaceChildren(...projects.map((project) => {
    const item = createResultItem(project.name, [project.contactName, project.key].filter(Boolean).join(' · '));
    item.dataset.id = project.id;
    item.dataset.name = project.name;
    item.addEventListener('click', () => selectProject(project));
    return item;
  }));

  if (projects.length <= 3) {
    addCreateButton();
  }
}

function addCreateButton() {
  // No second creation while a created project waits to be linked, or may.
  if (createdProject || (linksCreatedProject && !pendingProjectChecked)) return;
  resultsDiv.insertAdjacentHTML('beforeend',
    '<button class="create-btn" id="create-project-btn">+ Crear proyecto nuevo</button>');
  document.getElementById('create-project-btn')!.addEventListener('click', async () => {
    // Popups close on blur, so the card-back section renders the form inline,
    // starting from the text the user searched for.
    await t.set('card', 'private', 'holdedCreateProjectOpen', { name: searchInput.value.trim() });
    t.closePopup();
  });
}

function createResultItem(name: string, subtitle: string): HTMLDivElement {
  const item = document.createElement('div');
  item.className = 'result-item';
  const avatar = document.createElement('div');
  avatar.className = 'result-avatar';
  avatar.textContent = name.split(' ').map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  const info = document.createElement('div');
  info.className = 'result-info';
  const nameEl = document.createElement('div');
  nameEl.className = 'result-name';
  nameEl.textContent = name;
  info.append(nameEl);
  if (subtitle) {
    const subtitleEl = document.createElement('div');
    subtitleEl.className = 'result-status';
    subtitleEl.textContent = subtitle;
    info.append(subtitleEl);
  }
  item.append(avatar, info);
  return item;
}

/** Saves the project on the card; returns the card data the description is built from. */
async function saveProjectLink(project: HoldedProject) {
  const data = await getCardData(t);
  data.projectId = project.id;
  data.projectName = project.name;
  await setCardData(t, data);
  return data;
}

async function writeProjectDescription(data: Awaited<ReturnType<typeof saveProjectLink>>) {
  const card = await t.card('id', 'desc');
  const newDesc = syncDescriptionSection(card.desc || '', data);
  await updateCardDescription(t, newDesc);
}

async function selectProject(project: HoldedProject) {
  const data = await saveProjectLink(project);
  try {
    await writeProjectDescription(data);
  } catch (err) { console.error('Holded: error syncing description', err); }
  t.closePopup();
}

function showSearchError(err: unknown) {
  const error = document.createElement('div');
  error.className = 'error';
  error.textContent = `Error: ${(err as Error).message}`;
  resultsDiv.replaceChildren(error);
}

async function doSearch() {
  const query = searchInput.value.trim();
  if (!query) {
    renderResults([], query);
    return;
  }

  resultsDiv.innerHTML = '<div class="loading">Buscando...</div>';
  try {
    const { results } = await searchProjects(t, query);
    renderResults(results, query);
  } catch (err) {
    showSearchError(err);
  }
}

searchInput.addEventListener('input', () => {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(doSearch, 300);
});

// With ?created=1 the empty state (and its create button) waits until no
// project is known to be pending, so a second creation cannot start mid-link.
if (!linksCreatedProject) renderResults([], '');

// Opened by the card-back right after its inline form created a project: the
// section cannot write the description, so this popup links it, like a pick from
// the list, and closes. The pending project is removed only once the card data and
// the description are saved; any failure keeps it and offers a retry here, which
// never creates the project again.
const REST_SCOPE = { expiration: 'never', scope: 'read,write' };

function showLinkAction(message: string, label: string, needsAuthorization: boolean, isError: boolean) {
  const text = document.createElement('div');
  text.className = isError ? 'error' : 'empty';
  text.textContent = message;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link-action-btn';
  button.id = 'link-project-btn';
  button.textContent = label;
  button.addEventListener('click', () => {
    button.disabled = true;
    // Trello blocks the consent window unless authorize() starts inside the click.
    const authorized = needsAuthorization
      ? t.getRestApi().authorize(REST_SCOPE)
      : Promise.resolve();
    authorized.then(
      () => linkCreatedProject(),
      (err) => {
        console.error('Holded: Trello authorization failed', err);
        void offerCreatedProjectLink('No se pudo autorizar en Trello. Vuelve a intentarlo.');
      },
    );
  });
  resultsDiv.replaceChildren(text, button);
}

/** Links right away when the member already has a REST token; otherwise asks for a click. */
async function offerCreatedProjectLink(errorMessage?: string) {
  const project = createdProject!;
  let authorized = false;
  try {
    authorized = await t.getRestApi().isAuthorized();
  } catch (err) {
    console.error('Holded: error checking Trello authorization', err);
  }
  if (authorized && !errorMessage) {
    await linkCreatedProject();
    return;
  }
  if (!authorized) {
    showLinkAction(
      errorMessage || `Autoriza a Holded en Trello para vincular «${project.name}» a la tarjeta.`,
      'Autorizar y vincular',
      true,
      Boolean(errorMessage),
    );
    return;
  }
  showLinkAction(errorMessage!, 'Reintentar', false, true);
}

async function linkCreatedProject() {
  const project = createdProject!;
  resultsDiv.innerHTML = '<div class="loading">Vinculando proyecto...</div>';
  try {
    const data = await saveProjectLink(project);
    await writeProjectDescription(data);
    await removePendingProject(t);
  } catch (err) {
    console.error('Holded: error linking the created project', err);
    await offerCreatedProjectLink(`No se pudo vincular «${project.name}»: ${(err as Error).message}`);
    return;
  }
  t.closePopup();
}

async function startCreatedProjectLink() {
  createdProject = await getPendingProject(t);
  if (!createdProject) {
    pendingProjectChecked = true;
    // Render again what is typed, now with the create button.
    clearTimeout(debounceTimer);
    await doSearch();
    return;
  }
  await offerCreatedProjectLink();
}

if (linksCreatedProject) {
  startCreatedProjectLink().catch((err) => {
    console.error('Holded: error linking the created project', err);
    showSearchError(err);
  });
}
