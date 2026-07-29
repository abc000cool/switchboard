"use client";

/**
 * Company settings — the admin surface that used to require curl.
 *
 * Three sections: COMPANY (name + invite code, owner can rotate it), RUNNERS
 * (mint/revoke runner tokens; the token is displayed exactly once), and
 * MEMBERS (list, owner can remove non-owners). Live data (org, runners) comes
 * from the same LiveProvider poll the dashboard uses; the caller's role and
 * the member list are fetched on mount from /api/orgs and /api/orgs/members.
 * Every request is same-origin, scoped by the session cookie.
 */
import "../dashboard/dashboard.css";
import "./settings.css";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  KeyRound,
  Monitor,
  Moon,
  RotateCw,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { LiveProvider, useLive } from "@/lib/live";
import type { Membership, Runner } from "@/lib/contracts";

/* --------------------------------- helpers --------------------------------- */

type Role = "owner" | "member";

type OrgsResponse = {
  user?: { id: string; email: string | null };
  org?: { id: string; name: string; invite_code: string; role: Role } | null;
  error?: string;
};

type MembersResponse = { members?: Membership[]; error?: string };

type MintResponse = {
  runner?: { id: string; name: string };
  token?: string;
  note?: string;
  error?: string;
};

type RotateResponse = { invite_code?: string; error?: string };

/** Pull a usable error string out of an API body, if there is one. */
function apiError(data: unknown): string | null {
  if (data && typeof data === "object" && "error" in data) {
    const e = (data as { error?: unknown }).error;
    if (typeof e === "string" && e) return e;
  }
  return null;
}

function timeAgo(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.floor(mo / 12)}y ago`;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = (parts[0] ?? "").charAt(0);
  const second =
    parts.length > 1 ? (parts[parts.length - 1] ?? "").charAt(0) : (parts[0] ?? "").charAt(1);
  return (first + second).toUpperCase() || "?";
}

/** Clipboard write with a legacy fallback for non-secure contexts. */
function legacyCopy(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const onCopy = useCallback(async () => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = legacyCopy(text);
    }
    if (!ok) return;
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  }, [text]);

  return (
    <button
      type="button"
      className={copied ? "settings-copy-button is-copied" : "settings-copy-button"}
      onClick={() => void onCopy()}
      aria-label={copied ? "Copied to clipboard" : `${label} to clipboard`}
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}

function ErrorNote({ text }: { text: string }) {
  return (
    <p className="settings-error" role="alert">
      <AlertTriangle size={12} />
      <span>{text}</span>
    </p>
  );
}

/* ---------------------------------- theme ---------------------------------- */

type ThemeMode = "system" | "light" | "dark";

/** Same storage key and resolution the dashboard uses, so the choice carries over. */
function useTheme() {
  const [themeMode, setThemeMode] = useState<ThemeMode>("system");
  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">("light");

  useEffect(() => {
    const stored = window.localStorage.getItem("roster-theme") as ThemeMode | null;
    if (stored && ["system", "light", "dark"].includes(stored)) setThemeMode(stored);
  }, []);

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      setResolvedTheme(themeMode === "system" ? (media.matches ? "dark" : "light") : themeMode);
    };
    sync();
    media.addEventListener("change", sync);
    window.localStorage.setItem("roster-theme", themeMode);
    return () => media.removeEventListener("change", sync);
  }, [themeMode]);

  const cycleTheme = useCallback(() => {
    setThemeMode((mode) => (mode === "system" ? "light" : mode === "light" ? "dark" : "system"));
  }, []);

  return { themeMode, cycleTheme, resolvedTheme };
}

/* --------------------------------- COMPANY --------------------------------- */

function CompanyCard({
  org,
  ready,
  role,
  refresh,
}: {
  org: { id: string; name: string; invite_code: string } | null;
  ready: boolean;
  role: Role | null;
  refresh: () => Promise<void>;
}) {
  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [rotatedCode, setRotatedCode] = useState<string | null>(null);

  const inviteCode = rotatedCode ?? org?.invite_code ?? "";

  async function rotate() {
    const ok = window.confirm(
      "Rotate the invite code? The old code stops working immediately — anyone still holding it will not be able to join. People already in the company are unaffected.",
    );
    if (!ok) return;
    setRotateError(null);
    setRotating(true);
    try {
      const res = await fetch("/api/orgs/rotate-invite", { method: "POST" });
      const data = (await res.json().catch(() => null)) as RotateResponse | null;
      if (res.status === 403) {
        throw new Error("Only the company owner can rotate the invite code.");
      }
      if (!res.ok || !data?.invite_code) {
        throw new Error(apiError(data) ?? `Couldn’t rotate the code (HTTP ${res.status}).`);
      }
      setRotatedCode(data.invite_code);
      void refresh();
    } catch (e) {
      setRotateError(e instanceof Error ? e.message : "Couldn’t rotate the code.");
    } finally {
      setRotating(false);
    }
  }

  return (
    <section className="dashboard-card settings-card" aria-labelledby="settings-company-heading">
      <div className="settings-company-grid">
        <div>
          <p className="settings-eyebrow" id="settings-company-heading">
            Company
          </p>
          {ready && org ? (
            <h2 className="settings-company-name">{org.name}</h2>
          ) : (
            <span className="settings-skeleton settings-skeleton-title" aria-hidden="true" />
          )}
          <p className="settings-card-sub">
            This is your company on Roster. The invite code on the right is how teammates get in —
            treat it like a password.
          </p>
        </div>
        <div className="settings-invite-block">
          <p className="settings-field-label">Invite code</p>
          {ready && org ? (
            <>
              <div className="settings-code-block">
                <code>{inviteCode}</code>
                <CopyButton text={inviteCode} />
              </div>
              <p className="settings-hint">Teammates join at /join with this code.</p>
              {role === "owner" ? (
                <div className="settings-action-row">
                  <button
                    type="button"
                    className="settings-button settings-button-ghost"
                    onClick={() => void rotate()}
                    disabled={rotating}
                  >
                    <RotateCw size={12} className={rotating ? "settings-spin" : undefined} />
                    {rotating ? "Rotating…" : "Rotate code"}
                  </button>
                </div>
              ) : null}
              {rotateError ? <ErrorNote text={rotateError} /> : null}
            </>
          ) : (
            <span className="settings-skeleton settings-skeleton-block" aria-hidden="true" />
          )}
        </div>
      </div>
    </section>
  );
}

/* --------------------------------- RUNNERS --------------------------------- */

function RunnersCard({
  runners,
  ready,
  refresh,
}: {
  runners: Runner[];
  ready: boolean;
  refresh: () => Promise<void>;
}) {
  const [newName, setNewName] = useState("");
  const [minting, setMinting] = useState(false);
  const [mintError, setMintError] = useState<string | null>(null);
  const [minted, setMinted] = useState<{
    id: string;
    name: string;
    token: string;
    note: string;
  } | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [origin, setOrigin] = useState("");

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  const sorted = [...runners].sort((a, b) => {
    if (a.status !== b.status) return a.status === "online" ? -1 : 1;
    return (Date.parse(b.last_seen) || 0) - (Date.parse(a.last_seen) || 0);
  });
  const online = runners.filter((r) => r.status === "online").length;

  async function mint(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (minting) return;
    setMintError(null);
    setMinting(true);
    try {
      const res = await fetch("/api/runners", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newName.trim() || "runner" }),
      });
      const data = (await res.json().catch(() => null)) as MintResponse | null;
      if (!res.ok || !data?.runner || !data.token) {
        throw new Error(
          apiError(data) ??
            (res.status === 429
              ? "Rate limited — wait a moment and try again."
              : `Couldn’t mint a token (HTTP ${res.status}).`),
        );
      }
      setMinted({
        id: data.runner.id,
        name: data.runner.name,
        token: data.token,
        note: data.note ?? "Save this token now — it is not shown again.",
      });
      setNewName("");
      void refresh();
    } catch (e2) {
      setMintError(e2 instanceof Error ? e2.message : "Couldn’t mint a token.");
    } finally {
      setMinting(false);
    }
  }

  async function revoke(r: Runner) {
    const ok = window.confirm(
      `Revoke “${r.name}”? Its token stops working immediately — the machine using it cannot reconnect until you mint a new token.`,
    );
    if (!ok) return;
    setRevokeError(null);
    setRevokingId(r.id);
    try {
      const res = await fetch(`/api/runners/${encodeURIComponent(r.id)}`, { method: "DELETE" });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      // 404 means it was already gone — refreshing the list is right either way.
      if (!res.ok && res.status !== 404) {
        throw new Error(apiError(data) ?? `Couldn’t revoke the runner (HTTP ${res.status}).`);
      }
      if (minted?.id === r.id) setMinted(null);
      await refresh();
    } catch (e) {
      setRevokeError(e instanceof Error ? e.message : "Couldn’t revoke the runner.");
    } finally {
      setRevokingId(null);
    }
  }

  const command = minted
    ? `npx roster-runner start --hub ${origin || "<your-hub-url>"} --token ${minted.token} --repo /path/to/your/repo`
    : "";

  return (
    <section className="dashboard-card settings-card" aria-labelledby="settings-runners-heading">
      <div className="settings-card-head">
        <div>
          <p className="settings-eyebrow" id="settings-runners-heading">
            Runners
          </p>
          <h2 className="settings-card-title">Runner machines</h2>
          <p className="settings-card-sub">
            A runner is a machine that runs real Claude Code sessions for your company. Mint a
            token below to start one anywhere; revoke a token to cut that machine off instantly.
          </p>
        </div>
        {ready && runners.length > 0 ? (
          <span className="settings-count">
            {online} of {runners.length} online
          </span>
        ) : null}
      </div>

      {!ready ? (
        <div className="runner-table" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <span key={i} className="settings-skeleton settings-skeleton-row" />
          ))}
        </div>
      ) : runners.length === 0 ? (
        <div className="settings-empty">
          No runners yet — mint a token below and start one on any machine you want agents to work
          from.
        </div>
      ) : (
        <div className="runner-table" role="table" aria-label="Runners">
          <div className="runner-table-head" role="row">
            <span role="columnheader">Runner</span>
            <span role="columnheader">Workspace</span>
            <span role="columnheader">Status</span>
            <span role="columnheader">Last seen</span>
            <span role="columnheader">
              <span className="visually-hidden">Actions</span>
            </span>
          </div>
          {sorted.map((r) => (
            <div key={r.id} className="runner-table-row" role="row">
              <span role="cell" className="runner-cell-name" title={r.name}>
                {r.name}
              </span>
              <span
                role="cell"
                className="runner-cell-workspace"
                title={r.workspace ?? undefined}
              >
                {r.workspace || "—"}
              </span>
              <span role="cell" className={`runner-state runner-state-${r.status}`}>
                <span className="runner-state-dot" aria-hidden="true" />
                {r.status === "online" ? "Online" : "Offline"}
              </span>
              <span role="cell" className="runner-cell-seen">
                {timeAgo(r.last_seen)}
              </span>
              <span role="cell" className="runner-cell-action">
                <button
                  type="button"
                  className="settings-button settings-button-danger settings-button-small"
                  onClick={() => void revoke(r)}
                  disabled={revokingId === r.id}
                  aria-label={`Revoke runner ${r.name}`}
                >
                  <Trash2 size={11} />
                  {revokingId === r.id ? "Revoking…" : "Revoke"}
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
      {revokeError ? <ErrorNote text={revokeError} /> : null}

      <form className="mint-form" onSubmit={(e) => void mint(e)}>
        <label className="visually-hidden" htmlFor="settings-runner-name">
          Runner name
        </label>
        <input
          id="settings-runner-name"
          className="mint-input"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder="Name the machine — e.g. build-box"
          maxLength={60}
          autoComplete="off"
        />
        <button
          type="submit"
          className="settings-button settings-button-primary"
          disabled={minting}
        >
          <KeyRound size={12} />
          {minting ? "Minting…" : "New runner token"}
        </button>
      </form>
      {mintError ? <ErrorNote text={mintError} /> : null}

      {minted ? (
        <div className="token-reveal" role="alert">
          <div className="token-reveal-head">
            <span className="token-reveal-icon" aria-hidden="true">
              <KeyRound size={13} />
            </span>
            <div className="token-reveal-copy">
              <p className="token-reveal-title">Token for “{minted.name}”</p>
              <p className="token-reveal-warning">{minted.note}</p>
            </div>
            <button
              type="button"
              className="token-reveal-dismiss"
              onClick={() => setMinted(null)}
              aria-label="Dismiss — I saved the token"
              title="Dismiss — I saved the token"
            >
              <X size={13} />
            </button>
          </div>
          <div className="token-code-block">
            <code>{minted.token}</code>
            <CopyButton text={minted.token} label="Copy token" />
          </div>
          <p className="settings-field-label">Start the runner on that machine</p>
          <div className="token-command-row">
            <div className="token-command-block">
              <code>{command}</code>
            </div>
            <CopyButton text={command} label="Copy command" />
          </div>
          <p className="settings-hint">
            Point --repo at the repository you want agents to work in.
          </p>
        </div>
      ) : null}
    </section>
  );
}

/* --------------------------------- MEMBERS --------------------------------- */

function MembersCard({
  role,
  orgName,
  refresh,
}: {
  role: Role | null;
  orgName: string | null;
  refresh: () => Promise<void>;
}) {
  const [members, setMembers] = useState<Membership[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadMembers = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch("/api/orgs/members", { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as MembersResponse | null;
      if (!res.ok) {
        throw new Error(apiError(data) ?? `Couldn’t load members (HTTP ${res.status}).`);
      }
      setMembers(data?.members ?? []);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Couldn’t load members.");
    }
  }, []);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  async function removeMember(m: Membership) {
    const ok = window.confirm(
      `Remove ${m.display_name} from ${orgName ?? "the company"}? They lose access immediately and can only come back with a valid invite code.`,
    );
    if (!ok) return;
    setActionError(null);
    setRemovingId(m.user_id);
    try {
      const res = await fetch(`/api/orgs/members/${encodeURIComponent(m.user_id)}`, {
        method: "DELETE",
      });
      const data = (await res.json().catch(() => null)) as
        | { error?: string; invite_code?: string }
        | null;
      if (res.status === 403) {
        throw new Error("Only the company owner can remove members.");
      }
      if (!res.ok) {
        throw new Error(apiError(data) ?? `Couldn’t remove the member (HTTP ${res.status}).`);
      }
      // Removal ROTATES the invite code (the removed member has seen the old
      // one). Re-poll so the code shown above updates immediately instead of
      // sitting stale until the next tick.
      if (data?.invite_code) void refresh();
      await loadMembers();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Couldn’t remove the member.");
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <section className="dashboard-card settings-card" aria-labelledby="settings-members-heading">
      <div className="settings-card-head">
        <div>
          <p className="settings-eyebrow" id="settings-members-heading">
            Members
          </p>
          <h2 className="settings-card-title">People{orgName ? ` in ${orgName}` : ""}</h2>
          <p className="settings-card-sub">
            Everyone who signed in with the invite code.
            {role === "owner"
              ? " As the owner you can remove members — owners cannot be removed."
              : ""}
          </p>
        </div>
        {members ? (
          <span className="settings-count">
            {members.length} {members.length === 1 ? "person" : "people"}
          </span>
        ) : null}
      </div>

      {loadError ? (
        <>
          <ErrorNote text={loadError} />
          <div className="settings-action-row">
            <button
              type="button"
              className="settings-button settings-button-ghost"
              onClick={() => void loadMembers()}
            >
              Retry
            </button>
          </div>
        </>
      ) : members === null ? (
        <ul className="member-list" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <li key={i} className="settings-skeleton settings-skeleton-row" />
          ))}
        </ul>
      ) : members.length === 0 ? (
        <div className="settings-empty">
          No members yet — share the invite code to bring your team in.
        </div>
      ) : (
        <ul className="member-list">
          {members.map((m) => (
            <li key={m.user_id} className="member-row">
              <span className="member-avatar" aria-hidden="true">
                {initials(m.display_name)}
              </span>
              <span className="member-name" title={m.display_name}>
                {m.display_name}
              </span>
              <span
                className={
                  m.role === "owner" ? "role-badge role-badge-owner" : "role-badge role-badge-member"
                }
              >
                {m.role}
              </span>
              {role === "owner" && m.role !== "owner" ? (
                <button
                  type="button"
                  className="settings-button settings-button-danger settings-button-small"
                  onClick={() => void removeMember(m)}
                  disabled={removingId === m.user_id}
                  aria-label={`Remove ${m.display_name} from the company`}
                >
                  <Trash2 size={11} />
                  {removingId === m.user_id ? "Removing…" : "Remove"}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {actionError ? <ErrorNote text={actionError} /> : null}
    </section>
  );
}

/* ---------------------------------- screen --------------------------------- */

function SettingsScreen() {
  const { org, runners, ready, stale, refresh } = useLive();
  const { themeMode, cycleTheme, resolvedTheme } = useTheme();
  const [role, setRole] = useState<Role | null>(null);

  // The live snapshot has no role, so ask /api/orgs once. Until it answers (or
  // if it fails) the page renders the member-safe view — no owner controls.
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await fetch("/api/orgs", { cache: "no-store" });
        if (res.status === 401) {
          window.location.assign("/login?next=/settings");
          return;
        }
        const data = (await res.json().catch(() => null)) as OrgsResponse | null;
        if (alive) setRole(data?.org?.role ?? null);
      } catch {
        /* role stays null */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const ThemeIcon = themeMode === "system" ? Monitor : themeMode === "light" ? Sun : Moon;

  return (
    <main className="atmosphere" data-theme={resolvedTheme}>
      <div className="ambient-shape ambient-shape-ring" aria-hidden="true" />
      <div className="ambient-shape ambient-shape-disc" aria-hidden="true" />
      <div className="ambient-shape ambient-shape-grid" aria-hidden="true" />
      <div className="app-window">
        <div className="main-column">
          <header className="top-header">
            <div className="settings-header-left">
              <Link href="/dashboard" className="map-back-button">
                <ArrowLeft size={13} strokeWidth={2.4} />
                Dashboard
              </Link>
              <div className="settings-header-copy">
                <h1 className="settings-title">Settings</h1>
                <p className="settings-subtitle">
                  {ready && org
                    ? `Invite code, runner tokens, and members for ${org.name}.`
                    : "Invite code, runner tokens, and members."}
                </p>
              </div>
            </div>
            <div className="settings-header-right">
              {ready && stale ? (
                <span className="stale-indicator">
                  <AlertTriangle size={10} />
                  Reconnecting…
                </span>
              ) : null}
              <button
                type="button"
                className="theme-control"
                onClick={cycleTheme}
                aria-label={`Theme: ${themeMode}. Click to change.`}
                title={`Theme: ${themeMode}`}
              >
                <ThemeIcon size={13} />
                <span>{themeMode}</span>
              </button>
            </div>
          </header>
          <div className="dashboard-scroll">
            {ready && !org ? (
              <div className="settings-grid">
                <section className="dashboard-card settings-card">
                  <p className="settings-eyebrow">Company</p>
                  <h2 className="settings-card-title">You’re not in a company yet</h2>
                  <p className="settings-card-sub">
                    Create one at{" "}
                    <Link className="settings-link" href="/onboarding">
                      /onboarding
                    </Link>{" "}
                    or join an existing company with an invite code at{" "}
                    <Link className="settings-link" href="/join">
                      /join
                    </Link>
                    .
                  </p>
                </section>
              </div>
            ) : (
              <div className="settings-grid">
                <CompanyCard org={org} ready={ready} role={role} refresh={refresh} />
                <RunnersCard runners={runners} ready={ready} refresh={refresh} />
                <MembersCard role={role} orgName={org?.name ?? null} refresh={refresh} />
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}

export default function SettingsPage() {
  return (
    <LiveProvider>
      <SettingsScreen />
    </LiveProvider>
  );
}
