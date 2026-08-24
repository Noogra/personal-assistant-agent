// /bind bootstrap. Owner-gated. Marks the current WhatsApp group as the one
// the bot listens to (stored in the local state file). Idempotent.

import { replies } from '../wa/replies.js';
import type { StateStore } from '../state.js';
import type { Logger } from '../log/logger.js';

export const ADMIN_BIND_COMMAND = '/bind';

export interface AdminBindArgs {
  state: StateStore;
  log: Logger;
  groupJid: string;
  senderIsOwner: boolean;
}

export interface AdminBindResult {
  replyHe: string;
  bound: boolean;
}

export function bindGroup(args: AdminBindArgs): AdminBindResult {
  const { state, log, groupJid, senderIsOwner } = args;

  if (!senderIsOwner) {
    return { replyHe: replies.notInOwnerScope(), bound: false };
  }
  if (state.boundGroupJid === groupJid) {
    return { replyHe: replies.alreadyBound(), bound: true };
  }
  state.bindGroup(groupJid);
  log.info({ groupJid }, 'Bound group.');
  return { replyHe: replies.groupBound(), bound: true };
}

export function isAdminBindCommand(text: string): boolean {
  return text.trim() === ADMIN_BIND_COMMAND;
}
