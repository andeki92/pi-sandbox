// VM backend: hardware virtualization checks, krun/QEMU, rootfs mode and guest image.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSandboxConfig, type SandboxFileConfig } from "./config.ts";

/** Default custom Gondolin image built by scripts/pi-build-image.sh (includes git, gh, ripgrep, jq). */
export const DEFAULT_CUSTOM_IMAGE_TAG = "pi-sandbox:latest";

export interface BackendConfig {
	vmm: "krun" | "qemu";
	rootfsMode: "readonly" | "cow";
	guestWorkspace: string;
	imagePath?: string;
	krunRunnerPath?: string;
	qemuPath?: string;
}

export function findExecutableOnPath(
	name: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const pathValue = env.PATH ?? "";
	for (const dir of pathValue.split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, name);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			const stat = fs.statSync(candidate);
			if (stat.isFile()) return candidate;
		} catch {
			// continue searching
		}
	}
	return undefined;
}

function findInstalledKrunRunner(packageRoot: string, env: NodeJS.ProcessEnv): string | undefined {
	const explicit = env.GONDOLIN_KRUN_RUNNER?.trim();
	if (explicit) {
		try {
			fs.accessSync(explicit, fs.constants.X_OK);
			return explicit;
		} catch {
			throw new Error(
				`GONDOLIN_KRUN_RUNNER is set to "${explicit}" but that file is missing or not executable.`,
			);
		}
	}

	const platformKey = `${process.platform}-${process.arch}`;
	const pkgRunner = path.join(
		packageRoot,
		"node_modules",
		`@earendil-works/gondolin-krun-runner-${platformKey}`,
		"bin",
		"gondolin-krun-runner",
	);
	try {
		fs.accessSync(pkgRunner, fs.constants.X_OK);
		return pkgRunner;
	} catch {
		// fall through to PATH lookup
	}

	return findExecutableOnPath("gondolin-krun-runner", env);
}

export function resolveBackendConfig(
	packageRoot: string,
	env: NodeJS.ProcessEnv = process.env,
	hasCustomImage?: (imageRef: string) => boolean,
	sandboxConfig?: SandboxFileConfig,
): BackendConfig {
	const cfg = sandboxConfig ?? loadSandboxConfig(env);

	const requestedVmm = (env.PI_SANDBOX_VMM?.trim() || cfg.vm.vmm || "").toLowerCase();
	if (requestedVmm && requestedVmm !== "krun" && requestedVmm !== "qemu") {
		throw new Error(`Invalid sandbox vmm "${requestedVmm}". Expected "krun" or "qemu".`);
	}

	const requestedRootfs = (env.PI_SANDBOX_ROOTFS?.trim() || cfg.vm.rootfs || "").toLowerCase();
	if (requestedRootfs && requestedRootfs !== "readonly" && requestedRootfs !== "cow") {
		throw new Error(`Invalid sandbox rootfs "${requestedRootfs}". Expected "readonly" or "cow".`);
	}

	const allowEmulation = env.PI_SANDBOX_ALLOW_EMULATION === "1";

	if (process.platform === "linux") {
		const kvmDevice = env.PI_SANDBOX_KVM_DEVICE || "/dev/kvm";
		try {
			fs.accessSync(kvmDevice, fs.constants.R_OK | fs.constants.W_OK);
		} catch {
			if (!allowEmulation) {
				let hint = `On WSL2/Linux, ensure nested virtualization is enabled and run: sudo usermod -aG kvm "$USER" (then restart herdr / start a fresh login).`;
				try {
					const user = env.USER || os.userInfo().username;
					const dbGroups = execFileSync("id", ["-nG", user], {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "ignore"],
						timeout: 2000,
					});
					if (` ${dbGroups.trim()} `.includes(" kvm ")) {
						hint =
							"Your user IS already in the kvm group, but this shell inherited old groups from its parent session (e.g. a long-running herdr server). From a fresh WSL shell where `id` includes kvm, run: herdr server stop && herdr";
					}
				} catch {
					// keep default hint
				}
				throw new Error(
					`Hardware virtualization required: "${kvmDevice}" is missing or not readable/writable. ${hint}`,
				);
			}
		}
	}

	if (process.platform === "darwin" && !allowEmulation) {
		// macOS has no /dev/kvm: krun and QEMU (-accel hvf) both need
		// Hypervisor.framework, which a macOS VM without nested virtualization lacks.
		// PI_SANDBOX_HV_SUPPORT=0 can only force this check to fail (for tests).
		let hvSupported = false;
		if (env.PI_SANDBOX_HV_SUPPORT !== "0") {
			try {
				hvSupported =
					execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_support"], {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "ignore"],
						timeout: 2000,
					}).trim() === "1";
			} catch {
				hvSupported = false;
			}
		}
		if (!hvSupported) {
			throw new Error(
				"Hardware virtualization required: macOS Hypervisor.framework is unavailable (sysctl kern.hv_support != 1). Inside a macOS VM, nested virtualization must be enabled.",
			);
		}
	}

	const qemuArchBinary = process.arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
	const qemuImg = findExecutableOnPath("qemu-img", env);

	const defaultVmm: "krun" | "qemu" =
		(process.platform === "linux" && process.arch === "x64") ||
		(process.platform === "darwin" && process.arch === "arm64")
			? "krun"
			: "qemu";

	const vmm: "krun" | "qemu" = (requestedVmm as "krun" | "qemu" | "") || defaultVmm;

	let krunRunnerPath: string | undefined;
	let qemuPath: string | undefined;

	if (vmm === "krun") {
		krunRunnerPath = findInstalledKrunRunner(packageRoot, env);
		if (!krunRunnerPath) {
			throw new Error(
				`Gondolin krun runner binary not found. Run scripts/pi-bootstrap.sh (which installs optional platform dependencies) or set vmm = "qemu" with ${qemuArchBinary} installed.`,
			);
		}
	} else {
		const explicitQemu = env.PI_SANDBOX_QEMU_PATH?.trim();
		if (explicitQemu) {
			try {
				fs.accessSync(explicitQemu, fs.constants.X_OK);
				qemuPath = explicitQemu;
			} catch {
				throw new Error(
					`PI_SANDBOX_QEMU_PATH="${explicitQemu}" is missing or not executable.`,
				);
			}
		} else {
			qemuPath = findExecutableOnPath(qemuArchBinary, env);
			if (!qemuPath) {
				throw new Error(
					`QEMU binary "${qemuArchBinary}" not found on PATH. Install qemu-system-x86 or use vmm = "krun".`,
				);
			}
		}
	}

	const envImage = env.PI_SANDBOX_IMAGE?.trim();
	const configuredImage = envImage || cfg.vm.image || DEFAULT_CUSTOM_IMAGE_TAG;

	let imagePath: string | undefined;
	let hasBakedWorkspaceMount = false;
	if (envImage) {
		imagePath = envImage;
		hasBakedWorkspaceMount = envImage.startsWith("pi-sandbox");
	} else if (hasCustomImage?.(configuredImage)) {
		imagePath = configuredImage;
		hasBakedWorkspaceMount = configuredImage.startsWith("pi-sandbox");
	}

	let rootfsMode: "readonly" | "cow";
	if (requestedRootfs) {
		if (requestedRootfs === "cow" && !qemuImg) {
			throw new Error(
				`rootfs = "cow" requires "qemu-img" on PATH (install qemu-utils or qemu, or use rootfs = "readonly").`,
			);
		}
		rootfsMode = requestedRootfs as "readonly" | "cow";
	} else {
		rootfsMode = hasBakedWorkspaceMount || !qemuImg ? "readonly" : "cow";
	}

	const guestWorkspace =
		rootfsMode === "cow" || hasBakedWorkspaceMount ? "/workspace" : "/tmp/workspace";

	return {
		vmm,
		rootfsMode,
		guestWorkspace,
		imagePath,
		krunRunnerPath,
		qemuPath,
	};
}
