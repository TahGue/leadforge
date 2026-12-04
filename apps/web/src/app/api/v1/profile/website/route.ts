import { z } from "zod";
import { MAX_ROUNDS, profileFromWebsite } from "@leadforge/pipeline";
import { parseBody } from "@leadforge/shared";
import { json, withAuth } from "@/lib/api";

export const dynamic = "force-dynamic";
// Reading a site plus one local-model call; the first call also loads the model.
export const maxDuration = 180;

const body = z.object({
  url: z.string().trim().min(4).max(2048),
  round: z.number().int().min(1).max(MAX_ROUNDS).optional(),
  answers: z
    .array(z.object({ question: z.string().trim().min(1).max(200), answer: z.string().trim().min(1).max(400) }))
    .max(12)
    .optional(),
});

/**
 * "Start from my website": read the user's company website and suggest a buyer
 * profile (industries, keywords, countries) plus follow-up questions. Send the
 * answers back with the next round to refine it. Read-only: nothing is stored
 * until the user applies the profile in the project wizard.
 */
export const POST = withAuth(async (request) => {
  const input = await parseBody(request, body);
  return json({ data: await profileFromWebsite(input) });
}, "ANALYST");
