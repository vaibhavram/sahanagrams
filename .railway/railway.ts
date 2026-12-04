import { defineRailway, github, project, service, volume } from "railway/iac";

export default defineRailway(() => {
  const sahanagramsVolume = volume("sahanagrams-volume", { alerts: { usage: { "100": {}, "80": {}, "95": {} } }, allowOnlineResize: true, region: "sfo", sizeMB: 5000 });
  const sahanagrams = service("sahanagrams", {
    source: github("vaibhavram/sahanagrams"),
    build: { buildEnvironment: "V3", builder: "RAILPACK" },
    // node directly, not `npm start`: through npm, SIGTERM stops at its `sh -c` and node is killed without saving (perf audit, 2026-12-04)
    start: "node server.js",
    replicas: { "sfo": 1 },
    domains: ["sahanagrams.com", "sahanagrams.vaibhavramamoorthy.com"],
    volumeMounts: { "/data": sahanagramsVolume },
  });

  return project("sahanagrams", {
    variables: { managed: false },
    resources: [sahanagrams, sahanagramsVolume],
  });
});
