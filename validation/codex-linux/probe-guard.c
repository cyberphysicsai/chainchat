#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

extern char **environ;

static int valid_root(const char *root)
{
    const char prefix[] = "/opt/cc-l43-codex.";
    if (strlen(root) != sizeof(prefix) - 1 + 8 || strncmp(root, prefix, sizeof(prefix) - 1) != 0)
        return 0;
    for (const unsigned char *suffix = (const unsigned char *) root + sizeof(prefix) - 1; *suffix; ++suffix)
        if (!isalnum(*suffix))
            return 0;
    return 1;
}

static int owned_path(const char *actual, const char *root, const char *tail)
{
    char expected[PATH_MAX];
    int length = snprintf(expected, sizeof(expected), "%s/%s", root, tail);
    return length > 0 && (size_t) length < sizeof(expected) && strcmp(expected, actual) == 0;
}

static int stdio_closed_to_sockets(void)
{
    struct stat input, output, errors, nullDevice;
    return stat("/dev/null", &nullDevice) == 0 && S_ISCHR(nullDevice.st_mode) &&
        fstat(STDIN_FILENO, &input) == 0 && S_ISCHR(input.st_mode) && input.st_rdev == nullDevice.st_rdev &&
        fstat(STDOUT_FILENO, &output) == 0 && S_ISFIFO(output.st_mode) &&
        (fcntl(STDOUT_FILENO, F_GETFL) & O_ACCMODE) == O_WRONLY &&
        fstat(STDERR_FILENO, &errors) == 0 && S_ISFIFO(errors.st_mode) &&
        (fcntl(STDERR_FILENO, F_GETFL) & O_ACCMODE) == O_WRONLY;
}

static int deny_ip_family(int family)
{
    int handle = socket(family, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (handle < 0)
        return errno == EAFNOSUPPORT || errno == EPERM || errno == EACCES;
    close(handle);
    return 0;
}

int main(int argc, char **argv)
{
    const char *failure = "guard-entry";
    if (argc != 5 || getuid() < 1000 || geteuid() != getuid() || getgid() < 1000 ||
        getegid() != getgid() || getgroups(0, NULL) != 0 || getpid() != 1 ||
        prctl(PR_GET_NO_NEW_PRIVS, 0L, 0L, 0L, 0L) != 1 || prctl(PR_GET_SECCOMP, 0L, 0L, 0L, 0L) != 2)
        goto failed;
    failure = "guard-owned-path";
    if (!valid_root(argv[4]) || !owned_path(argv[1], argv[4], "install/releases/2.0.3/node/bin/node") ||
        !owned_path(argv[2], argv[4], "probe/catalog.mjs") ||
        !owned_path(argv[3], argv[4], "install/releases/2.0.3"))
        goto failed;
    failure = "guard-descriptors";
    if (!stdio_closed_to_sockets() || syscall(SYS_close_range, 3U, UINT_MAX, 0U) != 0)
        goto failed;
    failure = "guard-process-group";
    if ((getpgrp() == 0 && setsid() < 0) || getpgrp() <= 0)
        goto failed;
    failure = "guard-ip-family-filter";
    if (!deny_ip_family(AF_INET) || !deny_ip_family(AF_INET6))
        goto failed;
    failure = "guard-local-broker-family";
    int unixSocket = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (unixSocket < 0)
        goto failed;
    close(unixSocket);
    failure = "guard-working-directory";
    char workspace[PATH_MAX];
    int length = snprintf(workspace, sizeof(workspace), "%s/state/workspace", argv[4]);
    if (length <= 0 || (size_t) length >= sizeof(workspace) || chdir(workspace) != 0)
        goto failed;
    failure = "guard-stdio-receipt";
    if (puts("{\"ipv4SocketDenied\":true,\"ipv6SocketDenied\":true,\"unixDomainSocketAvailable\":true,"
             "\"inheritedNonStdioDescriptorsClosed\":true}") == EOF || fflush(stdout) == EOF)
        goto failed;
    char *const launch[] = {
        argv[1], "--no-warnings", "--max-old-space-size=256", argv[2], argv[3], argv[4], NULL,
    };
    execve(argv[1], launch, environ);
    failure = "guard-exec";
failed:
    fprintf(stderr, "{\"normalNodeLaunch\":false,\"stage\":\"%s\"}\n", failure);
    return 1;
}
