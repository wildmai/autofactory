import { readFileSync } from "node:fs";
export const page = (name) => readFileSync(`site/${name}`, "utf8");
export const textOf = (s) => s.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
export const anchors = (s) =>
  [...s.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].map((m) => ({
    attrs: Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]])),
    text: textOf(m[2]),
  }));
export const cards = (s) => [...s.matchAll(/<li class="card[^"]*">([\s\S]*?)<\/li>/g)].map((m) => m[1]);
export const footer = (s) => s.match(/<footer\b[\s\S]*?<\/footer>/i)?.[0] ?? "";
export const navLink = (s, label) => anchors(s.match(/<nav\b[\s\S]*?<\/nav>/i)?.[0] ?? "").find((a) => a.text === label);
