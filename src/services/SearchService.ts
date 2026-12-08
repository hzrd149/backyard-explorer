import type { ProfilePointer } from "applesauce-core/helpers";
import { planQuery, resolvePlan, tryPlanQuery } from "./QueryPlanner";
import { map, shareReplay, startWith, switchMap, from } from "rxjs";
import { config$, getLookupProviders, localRelays$ } from "./ConfigService";
import { createTimelineFeed, type TimelineFeed } from "./TimelineFeed";
import { createAscendingFeed } from "./AscendingFeed";
import { createAnchoredFeed } from "./AnchoredFeed";

export async function isSearchSupported(): Promise<boolean> {
  try {
    return (await window.nostrdb.supports()).includes("search");
  } catch (error) {
    console.error("Failed to check search support:", error);
    return false;
  }
}

export const searchSupported$ = localRelays$.pipe(
  switchMap(() => from(isSearchSupported()).pipe(startWith(undefined))),
  shareReplay({ bufferSize: 1, refCount: true }),
);

function isLookupSupported(): boolean {
  return getLookupProviders().length > 0;
}

export const lookupSupported$ = config$.pipe(map(isLookupSupported));

// Check if a query requires search functionality (has search text)
export function requiresSearch(query: string): boolean {
  return tryPlanQuery(query)?.needsSearch ?? false;
}

// Check if a query requires profile lookup functionality
export function requiresProfileLookup(query: string): boolean {
  return (tryPlanQuery(query)?.profileLookup.length ?? 0) > 0;
}

// Best matching pubkey for a by:/mentions: name from the configured lookup providers
async function lookupPubkey(name: string): Promise<string | undefined> {
  const { lookupProfiles } = await import("./LookupService");
  const results = await lookupProfiles(name);
  return results[0]?.pubkey;
}

// Create an infinitely scrolling feed of events for a query, resolving usernames first
export async function searchFeed(query: string): Promise<TimelineFeed> {
  const db = window.nostrdb;

  if (!db) {
    throw new Error("NostrDB not available");
  }

  // Parse the query into one filter per OR branch; throws a QueryError on bad syntax
  const plan = planQuery(query);

  // Only require search support if the query actually needs search functionality
  if (plan.needsSearch && !(await isSearchSupported())) {
    throw new Error("Search not supported");
  }

  // Resolve by:/mentions: names via the lookup providers
  const filters = await resolvePlan(plan, lookupPubkey);

  // Debug: Log the query and generated filters
  console.log(`Searching for: "${query}"`);
  console.log("Generated filters:", filters);

  // sort:old walks forward from the oldest match instead of back from the newest.
  // The timeline map can restart either at another time
  const ascending = plan.sort === "old";
  return createAnchoredFeed(filters, ascending, (anchor) =>
    ascending
      ? createAscendingFeed(filters, { cap: plan.limit, anchor })
      : createTimelineFeed(filters, { cap: plan.limit, anchor }),
  );
}

// Search for profiles using the configured lookup providers
export async function searchProfiles(query: string): Promise<ProfilePointer[]> {
  try {
    // Parse the query to extract profile lookup terms
    const { profileLookup } = planQuery(query);

    if (profileLookup.length === 0) {
      throw new Error("No profile lookup terms found in query");
    }

    // Check if lookup is supported
    if (!isLookupSupported()) {
      throw new Error("No lookup providers are configured");
    }

    // Look up every term, e.g. p:(alice OR bob), and merge the results
    const { lookupProfiles } = await import("./LookupService");
    const lists = await Promise.all(
      profileLookup.map((term) => lookupProfiles(term, 10)),
    );

    const seen = new Set<string>();
    const results = lists.flat().filter((profile) => {
      if (seen.has(profile.pubkey)) return false;
      seen.add(profile.pubkey);
      return true;
    });
    console.log(`Found ${results.length} profile results:`, results);

    return results;
  } catch (error) {
    console.error("Profile lookup failed:", error);
    throw error;
  }
}
