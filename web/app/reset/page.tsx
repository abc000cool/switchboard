"use client";

/**
 * Request a password reset. Depends on the Supabase project being able to send
 * email (custom SMTP or confirmation emails configured) — the UI is honest
 * about that after submission.
 */
import { useState, type FormEvent } from "react";
import { supabaseBrowser } from "@/lib/supabase/browser";
import "../login/login.css";

export default function ResetRequestPage() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const supabase = supabaseBrowser();
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/reset/update`,
    });
    setBusy(false);
    if (error) return setError(error.message);
    setNote("If that address has an account, a reset link is on its way. The link opens a page to set a new password.");
  };

  return (
    <main className="auth-root">
      <form className="auth-card" onSubmit={submit}>
        <h1>Reset password</h1>
        <p className="sub">We’ll email you a link to set a new one.</p>
        <label className="auth-field">
          <span>Email</span>
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" />
        </label>
        {error && <p className="auth-error">{error}</p>}
        {note && <p className="auth-note">{note}</p>}
        <div className="auth-actions">
          <button className="auth-primary" type="submit" disabled={busy || !email}>
            {busy ? "Sending…" : "Send reset link"}
          </button>
        </div>
        <p className="auth-foot">
          Remembered it? <a href="/login">Back to sign in</a>.
        </p>
      </form>
    </main>
  );
}
