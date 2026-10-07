import { defineConfig } from "drizzle-kit";
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/index.ts",
  out: "./src/drizzle",
  dbCredentials: { url: process.env.DATABASE_URL ?? "postgres://olliefms:olliefms@localhost:5432/olliefms" },
});
