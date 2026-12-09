import { supabase } from "./supabaseClient";

// Drop-in replacement for the claude.ai artifact `window.storage` API,
// backed by a single `kv_store` table in Supabase.
// - shared=false (default): scoped to the logged-in user (owner = auth.uid())
// - shared=true: visible to every logged-in user

async function currentUserId() {
  const { data, error } = await supabase.auth.getUser();
  if (error || !data?.user) throw new Error("Not authenticated");
  return data.user.id;
}

function scopeKey(key, shared, ownerId) {
  return shared ? `shared:${key}` : `${ownerId}:${key}`;
}

export const storage = {
  async get(key, shared = false) {
    try {
      const ownerId = shared ? null : await currentUserId();
      const scope_key = scopeKey(key, shared, ownerId);
      const { data, error } = await supabase
        .from("kv_store")
        .select("value, shared, updated_at")
        .eq("scope_key", scope_key)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return { key, value: data.value, shared: data.shared, updated_at: data.updated_at };
    } catch (e) {
      throw e;
    }
  },

  async set(key, value, shared = false) {
    const ownerId = shared ? null : await currentUserId();
    const scope_key = scopeKey(key, shared, ownerId);
    const { error } = await supabase.from("kv_store").upsert({
      scope_key,
      key,
      shared,
      owner: ownerId,
      value,
      updated_at: new Date().toISOString(),
    });
    if (error) throw error;
    return { key, value, shared };
  },

  // Safe "save only if nobody else saved since I last read" — used where
  // multiple people can be editing the same shared record (e.g. the bills
  // list) at nearly the same moment. expectedUpdatedAt is the updated_at
  // this caller last saw via get(); the write only applies if that still
  // matches what's in the database right now, so one person's save can
  // never silently erase another's. ok:false means someone else saved in
  // between — the caller should re-fetch the new data, re-apply their
  // change on top of it, and call this again.
  async trySet(key, value, expectedUpdatedAt, shared = false) {
    const ownerId = shared ? null : await currentUserId();
    const scope_key = scopeKey(key, shared, ownerId);
    const nowIso = new Date().toISOString();

    if (!expectedUpdatedAt) {
      // No row seen yet by this caller (first-ever save, or it couldn't be
      // read) — create/overwrite it. Can't compare-and-swap against nothing.
      const { error } = await supabase.from("kv_store").upsert({
        scope_key, key, shared, owner: ownerId, value, updated_at: nowIso,
      });
      if (error) throw error;
      return { ok: true, updated_at: nowIso };
    }

    const { data, error } = await supabase
      .from("kv_store")
      .update({ value, updated_at: nowIso })
      .eq("scope_key", scope_key)
      .eq("updated_at", expectedUpdatedAt)
      .select("updated_at");
    if (error) throw error;
    if (data && data.length > 0) return { ok: true, updated_at: nowIso };
    return { ok: false }; // someone else saved first — caller should retry
  },

  async delete(key, shared = false) {
    const ownerId = shared ? null : await currentUserId();
    const scope_key = scopeKey(key, shared, ownerId);
    const { error, count } = await supabase
      .from("kv_store")
      .delete({ count: "exact" })
      .eq("scope_key", scope_key);
    if (error) throw error;
    return { key, deleted: (count || 0) > 0, shared };
  },

  async list(prefix = "", shared = false) {
    const ownerId = shared ? null : await currentUserId();
    const query = supabase.from("kv_store").select("key");
    const filtered = shared
      ? query.eq("shared", true)
      : query.eq("shared", false).eq("owner", ownerId);
    const { data, error } = await filtered.ilike("key", `${prefix}%`);
    if (error) throw error;
    return { keys: (data || []).map((r) => r.key), prefix, shared };
  },
};