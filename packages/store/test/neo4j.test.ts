import { Neo4jStore } from "../src/index.js";
import { storeContract } from "./contract.js";

// Runs only when a Neo4j is reachable: KG_TEST_NEO4J_URI=bolt://localhost:7687 KG_TEST_NEO4J_PASSWORD=...
const uri = process.env.KG_TEST_NEO4J_URI;
storeContract(
  "neo4j",
  async () => new Neo4jStore({ uri: uri!, user: process.env.KG_TEST_NEO4J_USER ?? "neo4j", password: process.env.KG_TEST_NEO4J_PASSWORD ?? "testpassword" }),
  !!uri,
);
