import { useSyncExternalStore } from 'react';
import type { AccountStudio, AccountUser } from '@cricstudio/shared';
import { api } from './api';
import { prefs, studioStore } from './storage';

interface Account {
  session: string;
  user: AccountUser;
  /** studio ids kept in the account */
  studios: string[];
}

let current: Account | null = prefs.get<Account | null>('account', null);
const listeners = new Set<() => void>();
const set = (a: Account | null) => {
  current = a;
  prefs.set('account', a);
  listeners.forEach((l) => l());
};

const remember = (list: AccountStudio[]) => {
  for (const { role: _role, ...s } of [...list].reverse()) studioStore.save(s);
};

export const account = {
  get: () => current,

  signedIn(r: { session: string; user: AccountUser }) {
    set({ session: r.session, user: r.user, studios: [] });
    return account.sync();
  },

  /** bring the account's studios (and their current keys) into this browser */
  async sync() {
    if (!current) return;
    try {
      const r = await api.account(current.session);
      remember(r.studios);
      // left or removed on another device: its keys no longer work here either
      const ids = r.studios.map((s) => s.id);
      for (const id of current.studios) if (!ids.includes(id)) studioStore.remove(id);
      set({ ...current, user: r.user, studios: ids });
    } catch (e) {
      if ((e as { status?: number }).status === 401) set(null);
      else throw e;
    }
  },

  async keep(s: { id: string; hostToken: string; programToken: string }) {
    if (!current) return;
    await api.keepStudio(current.session, s);
    set({ ...current, studios: [...new Set([...current.studios, s.id])] });
  },

  forget(id: string) {
    studioStore.remove(id);
    if (current) set({ ...current, studios: current.studios.filter((x) => x !== id) });
  },

  /** studios kept in the account leave this browser; ones that exist only here stay */
  async signOut() {
    const a = current;
    if (!a) return;
    await api.logout(a.session).catch(() => undefined);
    a.studios.forEach((id) => studioStore.remove(id));
    set(null);
  },
};

export const useAccount = () => useSyncExternalStore((l) => (listeners.add(l), () => void listeners.delete(l)), account.get);
