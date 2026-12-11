// Check-group levels (lib/jobs/scoring.ts) as UI tones. Not a client module, so server pages
// (the home page's live strip) can use it too.
import type { Tone } from "@/components/ui";
import type { GroupLevel } from "@/lib/jobs/scoring";

export const LEVEL_TONE: Record<GroupLevel, Tone> = { green: "success", amber: "warn", red: "danger", tracked: "neutral", none: "neutral" };
