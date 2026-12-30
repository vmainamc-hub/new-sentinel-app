// @ts-nocheck
// The source project synced to its own cloud database. This app has no such backend, so every call resolves to "signed
// out, nothing stored" and the engines fall back to their local storage.
const result = { data: null, error: { message: 'Cloud storage is not available' } };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const chain = (): any =>
    new Proxy(function () {}, {
        get: (_t, key) => (key === 'then' ? (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok) : chain()),
        apply: () => chain(),
    });

export const supabase = {
    from: (_table: string) => chain(),
    auth: {
        getUser: async () => ({ data: { user: null }, error: null }),
        getSession: async () => ({ data: { session: null }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
};
