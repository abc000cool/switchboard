"use client";

/**
 * Landing page for the emailed recovery link. Supabase puts a recovery session
 * in the URL hash; the browser client absorbs it, after which updateUser can
 * set the new password.
 */
import { useEffect, useState, type FormEvent } from "react";
import { supabaseBrowser } from "@/lib/supabase/browser";
import "../../login/login.css";

export default function ResetUpdatePage() {
  const [password, setPassword] = useState("");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const supabase = supabaseBrowser();
    // The recovery link signs the user in via the URL hash; getSession makes
    // the client absorb it. Without a session, the link was bad or expired.
    supabase.auth.getSession().then(({ data }) => setReady(Boolean(data.session)));
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session) setReady(true);
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const supabase = supabaseBrowser();
    const { error } = await supabase.auth.updateUser({ password });
    setBusy(false);
    if (error) return setError(error.message);
    window.location.assign("/dashboard");
  };

  return (
    <main className="auth-root">
      <form className="auth-card" onSubmit={submit}>
        <h1>New password</h1>
        <p className="sub">
          {ready
            ? "Set a new password for your account."
            : "Waiting for a valid reset link… if you didn’t arrive here from the email, request a new one."}
        </p>
        <label className="auth-field">
          <span>New password</span>
          <input type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="at least 8 characters" />
        </label>
        {error && <p className="auth-error">{error}</p>}
        <div className="auth-actions">
          <button className="auth-primary" type="submit" disabled={busy || !ready || password.length < 8}>
            {busy ? "Saving…" : "Save and sign in"}
          </button>
        </div>
        <p className="auth-foot">
          <a href="/reset">Request a new link</a>
        </p>
      </form>
    </main>
  );
}
