import type { HoldedProject, TrelloContext } from './types';

// A project created in the card-back's inline form waits here until the
// search-project popup (which has a REST write context) links it to the card.
// public/card-back.html mirrors savePendingProject inline.
const PENDING_PROJECT_KEY = 'holdedPendingProject';

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export async function savePendingProject(t: TrelloContext, project: HoldedProject): Promise<void> {
  await t.set('card', 'private', PENDING_PROJECT_KEY, {
    id: project.id,
    name: project.name,
    contactName: project.contactName ?? null,
    key: project.key ?? null,
  });
}

export async function getPendingProject(t: TrelloContext): Promise<HoldedProject | null> {
  const stored = await t.get('card', 'private', PENDING_PROJECT_KEY);
  if (!stored || typeof stored !== 'object') return null;
  const project = stored as Record<string, unknown>;
  const id = text(project.id);
  const name = text(project.name);
  if (!id || !name) return null;
  return {
    id,
    name,
    contactName: text(project.contactName) || null,
    key: text(project.key) || null,
  };
}

export async function removePendingProject(t: TrelloContext): Promise<void> {
  await t.remove('card', 'private', PENDING_PROJECT_KEY);
}
