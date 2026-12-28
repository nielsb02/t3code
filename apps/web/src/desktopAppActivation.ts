import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopAppActivationFailure,
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
  MicroControlAction,
} from "@t3tools/contracts/desktopAppActivation";
import type { DesktopAppSessionListSuccess } from "@t3tools/contracts/desktopSessions";
import type {
  ExecutionEnvironmentPlatformOs,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts/environment";

export interface DesktopAppActivationProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}

export interface DesktopAppActivationTarget {
  readonly environmentId: EnvironmentId;
  readonly platform: ExecutionEnvironmentPlatformOs;
}

export interface DesktopAppActivationDependencies {
  readonly readSessions: () => Pick<
    DesktopAppSessionListSuccess,
    "environments" | "sidebarOrder" | "sidebarOrderReady"
  > | null;
  readonly executeMicroControl: (action: MicroControlAction) => boolean;
  readonly isEnvironmentConnected: (environmentId: EnvironmentId) => boolean;
  readonly findThread: (ref: ScopedThreadRef) => { readonly projectId: ProjectId } | null;
  readonly navigateThread: (ref: ScopedThreadRef) => Promise<void>;
  readonly getTarget: () => DesktopAppActivationTarget | null;
  readonly findProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => DesktopAppActivationProject | null;
  readonly createProject: (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ) => Promise<ProjectId>;
  readonly waitForProject: (projectRef: ScopedProjectRef) => Promise<void>;
  readonly openThread: (
    projectRef: ScopedProjectRef,
  ) => Promise<{ readonly threadId: ThreadId } | null>;
}

function failure(
  requestId: string,
  code: DesktopAppActivationFailure["code"],
  message: string,
): DesktopAppActivationFailure {
  return { version: 1, requestId, ok: false, code, message };
}

function desktopPlatformToEnvironmentOs(
  platform: Extract<DesktopAppActivationRequest, { type: "open-workspace" }>["platform"],
): ExecutionEnvironmentPlatformOs {
  return platform === "win32" ? "windows" : platform;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

export async function handleDesktopAppActivationRequest(
  request: DesktopAppActivationRequest,
  dependencies: DesktopAppActivationDependencies,
): Promise<DesktopAppActivationResponse> {
  if (request.type === "list-sessions") {
    const snapshot = dependencies.readSessions();
    if (snapshot === null) {
      return failure(
        request.requestId,
        "renderer-unavailable",
        "The desktop environment catalog is still loading.",
      );
    }
    return {
      version: 1,
      requestId: request.requestId,
      ok: true,
      type: "session-list",
      ...snapshot,
    };
  }
  if (request.type === "micro-control") {
    try {
      if (!dependencies.executeMicroControl(request.action)) {
        return failure(
          request.requestId,
          "micro-control-unavailable",
          "Focus an active chat in T3 Code before using Micro controls.",
        );
      }
      return { version: 1, requestId: request.requestId, ok: true, action: request.action };
    } catch (error) {
      return failure(
        request.requestId,
        "internal-error",
        errorMessage(error, "T3 Code could not execute the Micro control."),
      );
    }
  }
  if (request.type === "open-thread") {
    const ref = { environmentId: request.environmentId, threadId: request.threadId };
    if (!dependencies.isEnvironmentConnected(ref.environmentId)) {
      return failure(
        request.requestId,
        "environment-unavailable",
        "Connect this environment in the T3 desktop app first.",
      );
    }
    const thread = dependencies.findThread(ref);
    if (thread === null) {
      return failure(
        request.requestId,
        "thread-open-failed",
        "This session is not available in the T3 desktop app.",
      );
    }
    try {
      await dependencies.navigateThread(ref);
      return {
        version: 1,
        requestId: request.requestId,
        ok: true,
        projectId: thread.projectId,
        environmentId: ref.environmentId,
        threadId: ref.threadId,
      };
    } catch (error) {
      return failure(
        request.requestId,
        "thread-open-failed",
        errorMessage(error, "T3 Code could not open the session."),
      );
    }
  }
  const target = dependencies.getTarget();
  if (target === null) {
    return failure(
      request.requestId,
      "environment-unavailable",
      "The desktop app's primary local environment is not connected.",
    );
  }

  const requestPlatform = desktopPlatformToEnvironmentOs(request.platform);
  if (requestPlatform !== target.platform) {
    return failure(
      request.requestId,
      "platform-mismatch",
      `The command path is for ${requestPlatform}, but the desktop app's primary environment uses ${target.platform}. Cross-platform path mapping is not supported.`,
    );
  }

  let projectId = dependencies.findProject(target.environmentId, request.workspaceRoot)?.id ?? null;
  if (projectId === null) {
    try {
      projectId = await dependencies.createProject(target.environmentId, request.workspaceRoot);
      await dependencies.waitForProject({ environmentId: target.environmentId, projectId });
    } catch (error) {
      return failure(
        request.requestId,
        "project-create-failed",
        errorMessage(error, "T3 Code could not add the project."),
      );
    }
  }

  try {
    const opened = await dependencies.openThread({
      environmentId: target.environmentId,
      projectId,
    });
    if (opened === null) {
      return failure(
        request.requestId,
        "thread-open-failed",
        "T3 Code could not open a new thread for the project.",
      );
    }
    return {
      version: 1,
      requestId: request.requestId,
      ok: true,
      projectId,
      threadId: opened.threadId,
    };
  } catch (error) {
    return failure(
      request.requestId,
      "thread-open-failed",
      errorMessage(error, "T3 Code could not open a new thread for the project."),
    );
  }
}
