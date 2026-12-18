import { describe, expect, it, vi } from "vitest";

import { searchDevGitLab } from "../../../apps/api/src/extensions/dev-gitlab-search.ts";

const sha = "a".repeat(40);
const scope = 141564;
const mr = {
  iid: 17,
  project_id: scope,
  source_project_id: scope,
  target_project_id: scope,
  title: "RNDB2C-100 from person@example.com",
  source_branch: "feature/RNDB2C-100",
  state: "opened",
  sha,
  author: { name: "Mr Author", username: "mr.author", email: "private@example.com" },
};

describe("dev GitLab search", () => {
  it("returns an allowlisted, email-redacted DTO and only reads the permitted routes", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      expect(init?.method).toBe("GET");
      const url = String(input);
      if (url.includes("/commits?"))
        return Response.json([
          {
            id: sha,
            title: "Fix user@example.com\nsecret",
            author_name: "Name person@example.com",
            author_email: "person@example.com",
          },
        ]);
      if (url.includes("/pipelines?")) return Response.json([{ status: "success" }]);
      if (url.includes("/merge_requests?")) return Response.json([{ iid: 17 }]);
      if (url.endsWith("/merge_requests/17")) return Response.json(mr);
      throw new Error("unexpected call");
    });
    const result = await searchDevGitLab(fetcher, "RNDB2C-100", AbortSignal.timeout(1000));
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(result.matches[0]).toMatchObject({
      title: "RNDB2C-100 from [email скрыт]",
      author: { name: "Mr Author", username: "mr.author" },
      latestCommitAuthor: { name: "Name [email скрыт]", username: null },
      commits: [{ sha, message: "Fix [email скрыт]" }],
      pipeline: { status: "success" },
    });
    expect(JSON.stringify(result)).not.toContain("@example.com");
  });

  it("rejects foreign URLs and fork MRs", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ...mr, source_project_id: 1 }));
    await expect(
      searchDevGitLab(
        fetcher,
        "https://git.sberdevices.ru/other/project/-/merge_requests/17",
        AbortSignal.timeout(1000),
      ),
    ).rejects.toThrow("DEV_GITLAB_INPUT_INVALID");
    expect(fetcher).not.toHaveBeenCalled();
    await expect(
      searchDevGitLab(
        fetcher,
        "https://git.sberdevices.ru/rndbtoc/team-workflow-platform/-/merge_requests/17",
        AbortSignal.timeout(1000),
      ),
    ).rejects.toThrow("DEV_GITLAB_SCOPE_DENIED");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("stops at three search pages and reports incomplete", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/merge_requests?"))
        return Response.json(
          Array.from({ length: 20 }, () => ({ iid: 17 })),
          {
            headers: { "x-next-page": "4" },
          },
        );
      if (url.endsWith("/merge_requests/17")) return Response.json(mr);
      return Response.json([]);
    });
    const result = await searchDevGitLab(fetcher, "RNDB2C-100", AbortSignal.timeout(5000));
    expect(result.incomplete).toBe(true);
    expect(result.matches).toHaveLength(60);
    expect(
      fetcher.mock.calls.slice(0, 3).every(([url]) => String(url).includes("per_page=20")),
    ).toBe(true);
  });
});
