import axios from "axios";

async function readData(request) {
  const response = await request;
  return response.data;
}

export function fetchConfig() {
  return readData(axios.get("/api/ai/config"));
}

export function fetchTasks() {
  try {
    return Promise.resolve(axios.get("/api/ai/tasks")).then((response) => response?.data || { tasks: [] });
  } catch {
    return Promise.resolve({ tasks: [] });
  }
}

export function fetchEvalTasks() {
  return readData(axios.get("/api/ai/eval/tasks"));
}

export function fetchEvalReports() {
  return readData(axios.get("/api/ai/eval/reports"));
}

export function submitAutonomousRun({
  requirement,
  requirePlanApproval,
  requireDeliveryApproval,
  targetPath,
  targetKind,
} = {}) {
  return readData(axios.post("/api/ai/tasks", {
    requirement,
    executionMode: "autonomous",
    requirePlanApproval,
    requireDeliveryApproval,
    ...(targetPath ? { targetPath } : {}),
    ...(targetKind ? { targetKind } : {}),
  }));
}

export function fetchRunEvents(runId, afterSeq) {
  const suffix = afterSeq ? `&afterSeq=${afterSeq}` : "";
  return readData(axios.get(`/api/ai/tasks/${runId}/events?format=json${suffix}`));
}

export function fetchArtifactContent(runId, artifactName) {
  return readData(axios.get(`/api/ai/tasks/${runId}/artifacts/${encodeURIComponent(artifactName)}`));
}

export function approveRunGate(runId, payload) {
  return readData(axios.post(`/api/ai/tasks/${runId}/approve`, payload));
}

export function submitRunFollowup(runId, instruction) {
  return readData(axios.post(`/api/ai/tasks/${encodeURIComponent(runId)}/followup`, { instruction }));
}

export function cancelRun(runId, reason) {
  return readData(axios.post(`/api/ai/tasks/${runId}/cancel`, { reason }));
}

export function rerunTask(runId, payload) {
  return readData(axios.post(`/api/ai/tasks/${runId}/rerun`, payload));
}

export function getRunEventsUrl(runId) {
  return `/api/ai/tasks/${runId}/events`;
}

export function submitTask(payload) {
  return readData(axios.post("/api/ai/tasks", payload));
}

export function replayTask(taskId, options) {
  return readData(axios.post(`/api/ai/tasks/${taskId}/replay`, options));
}

export function fetchTask(taskId) {
  return readData(axios.get(`/api/ai/tasks/${taskId}`));
}

export function fetchStages(taskId) {
  return readData(axios.get(`/api/ai/tasks/${taskId}/stages`));
}

export function fetchArtifacts(taskId, type) {
  const suffix = type ? `?type=${encodeURIComponent(type)}` : "";
  return readData(axios.get(`/api/ai/tasks/${taskId}/artifacts${suffix}`));
}

export function runStage(taskId, stageId, options) {
  return readData(axios.post(`/api/ai/tasks/${taskId}/stages/${stageId}/run`, options));
}

export function runNextStage(taskId) {
  return readData(axios.post(`/api/ai/tasks/${taskId}/run-next`));
}

export function runAllStages(taskId) {
  return readData(axios.post(`/api/ai/tasks/${taskId}/run-all`));
}

export function deliveryPreview(taskId) {
  return readData(axios.get(`/api/ai/tasks/${taskId}/delivery/preview`));
}

export function deliveryCommit(taskId, options) {
  return readData(options === undefined
    ? axios.post(`/api/ai/tasks/${taskId}/delivery/commit`)
    : axios.post(`/api/ai/tasks/${taskId}/delivery/commit`, options));
}

export function remotePreview(taskId) {
  return readData(axios.get(`/api/ai/tasks/${taskId}/delivery/remote-preview`));
}

export function submitRemotePrAuthorization(taskId, remoteApproval) {
  return readData(axios.post(`/api/ai/tasks/${taskId}/delivery/pr`, remoteApproval));
}
