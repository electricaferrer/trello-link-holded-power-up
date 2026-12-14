import { describe, expect, it, vi } from 'vitest';
import { getPendingProject, removePendingProject, savePendingProject } from './pending-project';
import type { TrelloContext } from './types';

function trelloStore(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  const t = {
    set: vi.fn(async (_scope: string, _visibility: string, key: string, value: unknown) => { store[key] = value; }),
    get: vi.fn(async (_scope: string, _visibility: string, key: string) => store[key]),
    remove: vi.fn(async (_scope: string, _visibility: string, key: string) => { delete store[key]; }),
  } as unknown as TrelloContext;
  return { t, store };
}

describe('pending project (created in the card section, linked by the search-project popup)', () => {
  it('keeps the created project in card-private storage with only the fields the link needs', async () => {
    const { t, store } = trelloStore();

    await savePendingProject(t, {
      id: 'project-9',
      name: 'Obra Nueva',
      contactName: 'Cliente Uno',
      key: 'OBR9',
      // Extra fields from the proxy are not stored.
      ...({ description: 'x' } as object),
    });

    expect(t.set).toHaveBeenCalledWith('card', 'private', 'holdedPendingProject', {
      id: 'project-9',
      name: 'Obra Nueva',
      contactName: 'Cliente Uno',
      key: 'OBR9',
    });
    expect(await getPendingProject(t)).toEqual({ id: 'project-9', name: 'Obra Nueva', contactName: 'Cliente Uno', key: 'OBR9' });

    await removePendingProject(t);
    expect(store.holdedPendingProject).toBeUndefined();
    expect(await getPendingProject(t)).toBeNull();
  });

  it.each([
    ['nothing stored', undefined],
    ['no id', { name: 'Obra' }],
    ['a blank name', { id: 'project-1', name: '  ' }],
    ['a value that is not an object', 'project-1'],
  ])('returns null when there is %s', async (_name, value) => {
    const { t } = trelloStore({ holdedPendingProject: value });

    expect(await getPendingProject(t)).toBeNull();
  });
});
