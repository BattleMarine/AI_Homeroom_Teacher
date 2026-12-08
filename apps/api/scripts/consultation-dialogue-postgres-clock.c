#define _GNU_SOURCE
#include <errno.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#if !defined(__linux__) || !defined(__x86_64__)
#error 이 검증 라이브러리는 Linux x86-64에서만 사용한다.
#endif

static time_t realtime_offset;

__attribute__((constructor)) static void initialize_dialogue_clock(void) {
    const char *value = getenv("DIALOGUE_POSTGRES_REALTIME_OFFSET");
    char *end = NULL;
    errno = 0;
    long long seconds = value ? strtoll(value, &end, 10) : 0;
    if (!value || end == value || *end || errno != 0 || seconds < -2678400 || seconds > 2678400) {
        static const char message[] = "Dialogue PostgreSQL clock offset is missing or invalid.\n";
        ssize_t written = write(STDERR_FILENO, message, sizeof(message) - 1);
        (void)written;
        _exit(125);
    }
    realtime_offset = (time_t)seconds;
}

/* 임시 PostgreSQL 프로세스의 벽시각만 오프셋한다. 단조 시계는 커널 값을 반환한다. */
int clock_gettime(clockid_t clock_id, struct timespec *value) {
    int status = (int)syscall(SYS_clock_gettime, clock_id, value);
    if (status == 0 && (clock_id == CLOCK_REALTIME || clock_id == CLOCK_REALTIME_COARSE)) {
        value->tv_sec += realtime_offset;
    }
    return status;
}

int dialogue_gettimeofday(struct timeval *value, void *timezone) __asm__("gettimeofday");

int dialogue_gettimeofday(struct timeval *value, void *timezone) {
    int status = (int)syscall(SYS_gettimeofday, value, timezone);
    if (status == 0 && value) {
        value->tv_sec += realtime_offset;
    }
    return status;
}

time_t time(time_t *result) {
    struct timeval value;
    if (dialogue_gettimeofday(&value, NULL) != 0) return (time_t)-1;
    if (result) *result = value.tv_sec;
    return value.tv_sec;
}
