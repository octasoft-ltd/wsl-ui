/**
 * One-time Docker preparation commands, shown where the app reports why the
 * engine is unreachable. The app itself never runs these: reaching the engine
 * is the socket's file permission (root:docker), so starting dockerd and
 * joining the group belong to the user, in their own terminal.
 *
 * Kept in one place so the Docker page and the help dialog cannot drift apart.
 */

/** Full setup for a distribution that has no Docker at all (Ubuntu/Debian). */
export const DOCKER_SETUP_INSTALL = `sudo apt-get update && sudo apt-get install -y docker.io curl
sudo systemctl enable --now docker
sudo usermod -aG docker $USER
# re-enter the distribution (e.g. wsl --terminate Ubuntu) so the group applies
docker info >/dev/null && echo OK   # should succeed without sudo`;

/** Docker is installed but the daemon is not answering. */
export const DOCKER_SETUP_START_DAEMON = `sudo systemctl start docker
# on a distribution without systemd:
sudo service docker start
docker info >/dev/null && echo OK`;

/** The daemon answers for root but not for the current user. */
export const DOCKER_SETUP_SOCKET_PERMISSION = `sudo usermod -aG docker $USER
# leave and re-enter the distribution so the group applies:
# wsl --terminate <distro>  from Windows, then start it again
id -nG | tr ' ' '\\n' | grep -x docker && echo OK`;

/** Commands for the error the Docker page is reporting, by error kind. */
export function setupCommandsFor(kind: string | undefined): string {
  switch (kind) {
    case "daemonUnavailable":
      return DOCKER_SETUP_START_DAEMON;
    case "permissionDenied":
      return DOCKER_SETUP_SOCKET_PERMISSION;
    default:
      // notInstalled, timeouts and unclassified failures: the whole path.
      return DOCKER_SETUP_INSTALL;
  }
}
