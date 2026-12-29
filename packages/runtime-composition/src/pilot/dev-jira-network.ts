export function devBootstrapJiraEndpoint() {
  return {
    origin: "https://tasks.sberdevices.ru",
    addressRanges: ["10.135.255.197/32"],
    routes: [
      { path: "/", match: "EXACT" as const, methods: ["GET"], queryKeys: [] },
      {
        path: "/rest/api/2/project/RNDB2C",
        match: "EXACT" as const,
        methods: ["GET"],
        queryKeys: [],
      },
      {
        path: "/rest/api/2/mypermissions",
        match: "EXACT" as const,
        methods: ["GET"],
        queryKeys: ["projectKey", "permissions"],
      },
      {
        path: "/rest/api/2/search",
        match: "EXACT" as const,
        methods: ["GET"],
        queryKeys: ["jql", "fields", "maxResults", "startAt"],
      },
      {
        path: "/rest/api/2/issue/createmeta",
        match: "EXACT" as const,
        methods: ["GET"],
        queryKeys: ["projectIds", "issuetypeIds", "expand"],
      },
      { path: "/rest/api/2/issue", match: "EXACT" as const, methods: ["POST"], queryKeys: [] },
      {
        path: "/rest/api/2/issue/",
        match: "PREFIX" as const,
        methods: ["GET"],
        queryKeys: ["fields", "expand"],
      },
    ],
  };
}
