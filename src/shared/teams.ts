/** Teams a document can belong to. `all` documents are intended for every team. */
export const TEAMS = ["hr", "finance", "all"] as const;

export type Team = (typeof TEAMS)[number];
