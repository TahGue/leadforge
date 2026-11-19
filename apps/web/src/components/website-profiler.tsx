"use client";

/**
 * "Start from your website": the user enters their own company website, the
 * local AI describes what they sell and who buys it, and suggests buyer
 * industries, keywords and countries. Follow-up questions (with ready-made
 * options and free text) narrow or widen the profile, one round at a time.
 * Nothing is saved until the user applies the profile and saves the project.
 */
import { useState } from "react";
import { api } from "@/lib/client";
import type { KeywordSuggestion } from "./keyword-detector";

export interface WebsiteProfile extends KeywordSuggestion {
  url: string;
  title: string | null;
  pages: string[];
  offer: string;
  buyers: string;
  countries: { iso2: string; name: string }[];
  questions: { id: string; question: string; options: string[]; multiple: boolean }[];
  round: number;
}

type Answer = { question: string; answer: string };

export function WebsiteProfiler({ onApply }: { onApply: (profile: WebsiteProfile) => void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfile] = useState<WebsiteProfile | null>(null);
  const [history, setHistory] = useState<Answer[]>([]);
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [freeText, setFreeText] = useState<Record<string, string>>({});
  const [applied, setApplied] = useState(false);

  async function run(answers: Answer[], round: number) {
    setBusy(true);
    setError(null);
    setApplied(false);
    try {
      const next = await api<WebsiteProfile>("/api/v1/profile/website", { body: { url: url.trim(), answers, round } });
      setProfile(next);
      setHistory(answers);
      setPicked({});
      setFreeText({});
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function refine() {
    if (!profile) return;
    const fresh = profile.questions
      .map((q) => ({ question: q.question, answer: [...(picked[q.id] ?? []), freeText[q.id]?.trim()].filter(Boolean).join("; ") }))
      .filter((a) => a.answer);
    void run([...history, ...fresh], profile.round + 1);
  }

  const toggle = (id: string, option: string, multiple: boolean) =>
    setPicked((current) => {
      const chosen = current[id] ?? [];
      if (chosen.includes(option)) return { ...current, [id]: chosen.filter((o) => o !== option) };
      return { ...current, [id]: multiple ? [...chosen, option] : [option] };
    });

  const drop = <K extends "includeKeywords" | "excludeKeywords">(field: K, keyword: string) =>
    profile && setProfile({ ...profile, [field]: profile[field].filter((k) => k !== keyword) });
  const answeredNow = profile?.questions.some((q) => (picked[q.id]?.length ?? 0) > 0 || freeText[q.id]?.trim());

  return (
    <div className="card space-y-3 p-3">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim().length >= 4) void run([], 1);
        }}
      >
        <label className="min-w-[240px] flex-1 text-xs">
          <span className="muted">Start from your website: the AI reads it and suggests who is likely to buy from you</span>
          <input className="input mt-1" value={url} maxLength={2048} onChange={(e) => setUrl(e.target.value)} placeholder="yourcompany.com" />
        </label>
        <button type="submit" className="btn" disabled={busy || url.trim().length < 4}>
          {busy && !profile ? "Reading…" : "Read my website"}
        </button>
      </form>
      {busy ? <p className="muted text-xs">Reading the site and asking the local AI. This can take up to a minute.</p> : null}
      {error ? <p className="text-xs text-red-600">{error}</p> : null}

      {profile ? (
        <div className="space-y-3 text-xs">
          <div className="space-y-1">
            <p><span className="muted">You sell:</span> {profile.offer || "—"}</p>
            <p><span className="muted">Likely buyers:</span> {profile.buyers || "—"}</p>
            <p className="muted">Read {profile.pages.length} page{profile.pages.length === 1 ? "" : "s"} of {profile.title ?? profile.url}. Round {profile.round}. Click × to drop anything.</p>
          </div>
          <Row label="Buyer industries" empty="None">
            {profile.industries.map((i) => (
              <Chip key={i.industryId} title={i.reason} onRemove={() => setProfile({ ...profile, industries: profile.industries.filter((x) => x.industryId !== i.industryId) })}>
                {i.name} · {Math.round(i.confidence * 100)}%
              </Chip>
            ))}
          </Row>
          <Row label="Countries" empty="Not limited (choose under Geography)">
            {profile.countries.map((c) => (
              <Chip key={c.iso2} onRemove={() => setProfile({ ...profile, countries: profile.countries.filter((x) => x.iso2 !== c.iso2) })}>
                {c.name}
              </Chip>
            ))}
          </Row>
          <Row label="Include keywords" empty="None">
            {profile.includeKeywords.map((k) => <Chip key={k} onRemove={() => drop("includeKeywords", k)}>{k}</Chip>)}
          </Row>
          <Row label="Exclude keywords" empty="None">
            {profile.excludeKeywords.map((k) => <Chip key={k} tone="exclude" onRemove={() => drop("excludeKeywords", k)}>−{k}</Chip>)}
          </Row>

          {profile.questions.length ? (
            <div className="space-y-2 rounded border border-[var(--lf-line)] p-2">
              <p className="font-medium">A few questions to narrow or widen the search (optional)</p>
              {profile.questions.map((q) => (
                <div key={q.id} className="space-y-1">
                  <p>{q.question}{q.multiple ? <span className="muted"> (choose any)</span> : null}</p>
                  <div className="flex flex-wrap gap-1">
                    {q.options.map((option) => {
                      const on = picked[q.id]?.includes(option) ?? false;
                      return (
                        <button
                          key={option}
                          type="button"
                          aria-pressed={on}
                          onClick={() => toggle(q.id, option, q.multiple)}
                          className={`rounded-full border px-2 py-0.5 ${on ? "border-[var(--lf-accent)] bg-[var(--lf-accent)] text-white" : "border-[var(--lf-line)]"}`}
                        >
                          {option}
                        </button>
                      );
                    })}
                  </div>
                  <input
                    className="input"
                    maxLength={300}
                    value={freeText[q.id] ?? ""}
                    onChange={(e) => setFreeText({ ...freeText, [q.id]: e.target.value })}
                    placeholder="Or answer in your own words"
                  />
                </div>
              ))}
              <button type="button" className="btn" disabled={busy || !answeredNow} onClick={refine}>
                {busy ? "Updating…" : "Update the profile"}
              </button>
            </div>
          ) : (
            <p className="muted">No more questions: the profile is ready.</p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!profile.industries.length}
              onClick={() => {
                onApply(profile);
                setApplied(true);
              }}
            >
              Use this profile
            </button>
            <button type="button" className="btn" onClick={() => { setProfile(null); setHistory([]); }}>Discard</button>
            {applied ? <span className="muted">Applied: check Geography and Industry, then Review shows how many known companies match.</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Row({ label, empty, children }: { label: string; empty: string; children: React.ReactNode[] }) {
  return (
    <div>
      <p className="muted mb-1">{label}</p>
      <div className="flex flex-wrap gap-1">{children.length ? children : <span className="muted">{empty}</span>}</div>
    </div>
  );
}

function Chip({ children, onRemove, title, tone }: { children: React.ReactNode; onRemove: () => void; title?: string; tone?: "exclude" }) {
  return (
    <span title={title} className={`badge inline-flex items-center gap-1 ${tone === "exclude" ? "badge-red" : ""}`}>
      {children}
      <button type="button" aria-label="Remove" className="opacity-60 hover:opacity-100" onClick={onRemove}>×</button>
    </span>
  );
}
