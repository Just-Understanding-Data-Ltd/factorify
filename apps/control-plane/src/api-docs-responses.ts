/** An example answer of each operation that does not declare its answer yet, by use case id, for the web page of the reference. Long answers are cut short. */
export const RESPONSE_EXAMPLES: Readonly<Record<string, string>> = {
  "factories.getWorkflowView":
    '{"factoryId":"example-editorial","config":{"defaultTab":"compact","visibleTabs":["compact","timeline","history","dag"]}}',
  "factories.saveWorkflowView": '{"ok":true,"factoryId":"example-editorial","config":{"defaultTab":"dag"}}',
  "factories.resetWorkflowView": '{"ok":true,"factoryId":"example-editorial","config":{"defaultTab":"compact"}}',
  "bandits.list": '{"arms":[],"killAndSpawn":{"leaderArmId":null,"retireArmIds":[]},"metrics":[]}',
  "bandits.createArm": '{"ok":true,"arm":{"id":"arm_123","slug":"claude-high","status":"active"},"configHash":"a1b2c3d4e5f60708"}',
  "bandits.select": '{"ok":true,"selected":{"reason":"floor","draw":0.5}}',
  "bandits.decay": '{"ok":true,"updatedArms":4,"decayFactor":0.95}',
  "bandits.setArmStatus": '{"ok":true,"armId":"arm_123","status":"retired"}',
  "bandits.triggerGepa":
    '{"ok":true,"runId":"run_gepa_4f0c1d2e3a4b","factoryId":"example-editorial","parentArmId":"arm-example-baseline","agent":"writer","learntFromRuns":3,"notice":null}',
};
