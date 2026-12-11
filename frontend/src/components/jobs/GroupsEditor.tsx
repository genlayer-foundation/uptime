"use client";

import { useId } from "react";
import { Trash2 } from "lucide-react";
import { Button, Field, Input } from "@/components/ui";
import { uid, type DraftGroup, type DraftStep } from "./draft";

// Check groups (lib/jobs/scoring.ts): optional. Without any, every step is one group, "All checks",
// with a 100% target, and the job works as before. Steps pick their group in their own card.

function GroupRow({ g, onChange, onRemove, members }: { g: DraftGroup; onChange: (g: DraftGroup) => void; onRemove: () => void; members: string[] }) {
  const id = useId();
  return (
    <div className="grid gap-3 rounded-lg border border-border bg-surface p-4 sm:grid-cols-[2fr_1fr_auto] sm:items-end">
      <Field label="Group name" htmlFor={`${id}-name`} help={members.length ? `Steps: ${members.join(", ")}` : "No step in it yet"}>
        <Input id={`${id}-name`} value={g.name} placeholder="Uptime" onChange={(e) => onChange({ ...g, name: e.target.value })} />
      </Field>
      <Field label="Target %" htmlFor={`${id}-target`} help="Empty = tracked only">
        <Input id={`${id}-target`} className="font-mono" inputMode="decimal" value={g.targetText} placeholder="99" onChange={(e) => onChange({ ...g, targetText: e.target.value })} />
      </Field>
      <Button size="sm" variant="ghost" onClick={onRemove} aria-label="Remove group">
        <Trash2 className="h-3.5 w-3.5" />
      </Button>
      <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-foreground sm:col-span-3">
        <input type="checkbox" className="accent-purple" checked={g.headline} onChange={(e) => onChange({ ...g, headline: e.target.checked })} />
        Counts toward the job&apos;s status
      </label>
    </div>
  );
}

export function GroupsEditor({
  groups,
  steps,
  onChange,
}: {
  groups: DraftGroup[];
  steps: DraftStep[];
  onChange: (groups: DraftGroup[], steps: DraftStep[]) => void;
}) {
  const add = () => {
    const g: DraftGroup = { uid: uid(), name: groups.length ? "" : "Uptime", targetText: groups.length ? "" : "99", headline: groups.length === 0 };
    // The first group takes every step; later ones start empty.
    onChange([...groups, g], groups.length ? steps : steps.map((s) => ({ ...s, group: g.uid })));
  };
  const remove = (u: string) =>
    onChange(
      groups.filter((g) => g.uid !== u),
      steps.map((s) => (s.group === u ? { ...s, group: "" } : s))
    );
  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted">
        Optional. Score your steps in groups, each with its own target: a day is <span className="text-foreground">green</span> when at
        least that share of the group&apos;s checks passed on the first try, amber below it, red under 50%. Failures on Uptime&apos;s
        side (a transaction we could not send or read back) never count. The job&apos;s status is the groups that count toward it.
        Without groups, every step is one group with a 100% target.
      </p>
      {groups.map((g) => (
        <GroupRow
          key={g.uid}
          g={g}
          members={steps.filter((s) => s.group === g.uid).map((s) => s.id)}
          onChange={(x) => onChange(groups.map((y) => (y.uid === g.uid ? x : y)), steps)}
          onRemove={() => remove(g.uid)}
        />
      ))}
      <div>
        <Button size="sm" variant="secondary" onClick={add}>
          + Check group
        </Button>
      </div>
    </div>
  );
}
