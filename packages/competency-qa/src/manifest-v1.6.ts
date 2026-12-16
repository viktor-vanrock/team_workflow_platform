import type { CompetencyPackManifest, WorkTypeDefinition } from "@awp/competency-sdk";

import { qaCompetencyManifestV15, qaValidationWorkTypeDefinitionV15 } from "./manifest-v1.5.ts";

export const qaValidationWorkTypeDefinitionV16 = Object.freeze({
  ...qaValidationWorkTypeDefinitionV15,
  definitionVersion: "1.6.0",
  capabilityRequirements: Object.freeze(
    qaValidationWorkTypeDefinitionV15.capabilityRequirements
      .filter((requirement) => requirement.logicalRole !== "DEFECT_DESTINATION")
      .map((requirement) =>
        requirement.logicalRole === "QA_REQUEST_AUTHORITY" &&
        requirement.capabilityKey === "operational-work-item"
          ? Object.freeze({ ...requirement, operations: Object.freeze(["request.create"]) })
          : requirement,
      ),
  ),
} as const satisfies WorkTypeDefinition);

export const qaCompetencyManifestV16 = Object.freeze({
  ...qaCompetencyManifestV15,
  metadata: Object.freeze({ ...qaCompetencyManifestV15.metadata, version: "1.6.0" }),
  workTypes: Object.freeze([qaValidationWorkTypeDefinitionV16]),
} as const satisfies CompetencyPackManifest);
