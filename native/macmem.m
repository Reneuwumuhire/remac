// macmem — tiny native helper for Mac Sweeper's Memory tab.
//
// Reads memory stats straight from the Mach kernel (host_statistics64) — far
// faster and more accurate than parsing `vm_stat` text — and frees RAM WITHOUT
// root (so no password prompt) by briefly applying memory pressure: it touches
// a bounded amount of memory, forcing the kernel to reclaim inactive/cached
// and compressible pages, then releases it.
//
// Usage:  macmem stats        -> prints a JSON stats object
//         macmem free         -> frees RAM, prints {before,after,freed,stats}
//         macmem disk         -> prints {total,avail,used} matching Finder/About
//
// Build:  clang -O2 -arch arm64 -framework Foundation -o build/macmem native/macmem.m

#import <Foundation/Foundation.h>
#include <mach/mach.h>
#include <mach/mach_host.h>
#include <sys/sysctl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef struct {
    uint64_t total, used, available;
    uint64_t app, wired, compressed, cached;
    uint64_t free, inactive, speculative, purgeable, external, internal;
    uint64_t swap_used;
    int pressure;
} mem_t;

static uint64_t sysctl_u64(const char *name) {
    uint64_t v = 0;
    size_t len = sizeof(v);
    if (sysctlbyname(name, &v, &len, NULL, 0) != 0) return 0;
    return v;
}

static int read_mem(mem_t *m) {
    memset(m, 0, sizeof(*m));

    vm_size_t page = 0;
    host_page_size(mach_host_self(), &page);
    if (page == 0) page = 16384;

    vm_statistics64_data_t vm;
    mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
    if (host_statistics64(mach_host_self(), HOST_VM_INFO64,
                          (host_info64_t)&vm, &count) != KERN_SUCCESS) {
        return -1;
    }

    m->total = sysctl_u64("hw.memsize");

    m->free        = (uint64_t)vm.free_count        * page;
    m->inactive    = (uint64_t)vm.inactive_count    * page;
    m->speculative = (uint64_t)vm.speculative_count * page;
    m->wired       = (uint64_t)vm.wire_count        * page;
    m->compressed  = (uint64_t)vm.compressor_page_count * page;
    m->purgeable   = (uint64_t)vm.purgeable_count   * page;
    m->external    = (uint64_t)vm.external_page_count * page; // file-backed
    m->internal    = (uint64_t)vm.internal_page_count * page; // anonymous

    // Activity-Monitor-style breakdown.
    m->app    = m->internal > m->purgeable ? m->internal - m->purgeable : m->internal;
    m->cached = m->external + m->purgeable;
    m->used   = m->app + m->wired + m->compressed;
    if (m->used > m->total) m->used = m->total;
    m->available = m->total - m->used;

    // Swap used (bytes).
    struct xsw_usage sw;
    size_t swlen = sizeof(sw);
    if (sysctlbyname("vm.swapusage", &sw, &swlen, NULL, 0) == 0) {
        m->swap_used = sw.xsu_used;
    }

    m->pressure = m->total ? (int)((m->used * 100) / m->total) : 0;
    return 0;
}

static void print_stats(const mem_t *m) {
    const char *level = m->pressure >= 80 ? "high" : (m->pressure >= 60 ? "mid" : "low");
    printf("{\"total\":%llu,\"used\":%llu,\"available\":%llu,"
           "\"app\":%llu,\"wired\":%llu,\"compressed\":%llu,\"cached\":%llu,"
           "\"free\":%llu,\"swapUsed\":%llu,\"pressure\":%d,\"level\":\"%s\"}",
           m->total, m->used, m->available,
           m->app, m->wired, m->compressed, m->cached,
           m->free, m->swap_used, m->pressure, level);
}

// Free RAM without root: allocate & touch a bounded amount of memory to push
// the kernel into reclaiming inactive/cached/compressible pages, then release.
static void free_ram(const mem_t *before) {
    // Target the reclaimable footprint (inactive + speculative + cached + part
    // of the compressed pool), capped at half of RAM so we never push the
    // machine into a heavy swap storm.
    uint64_t target = before->inactive + before->speculative + before->cached + before->compressed / 2;
    uint64_t cap = before->total / 2; // <= 50% of physical RAM
    if (target > cap) target = cap;
    if (target < (512ull << 20)) target = 512ull << 20; // do something meaningful

    const size_t CHUNK = 64ull << 20; // 64 MB
    const size_t PAGE = 16384;
    size_t n = (size_t)(target / CHUNK) + 1;

    char **blocks = (char **)calloc(n, sizeof(char *));
    size_t got = 0;
    uint64_t touched = 0;
    for (size_t i = 0; i < n && touched < target; i++) {
        char *b = (char *)malloc(CHUNK);
        if (!b) break;                 // out of address space / pressure — stop
        for (size_t off = 0; off < CHUNK; off += PAGE) b[off] = (char)1; // fault in
        blocks[got++] = b;
        touched += CHUNK;
    }
    // Release everything — reclaimed pages stay reclaimed, raising "available".
    for (size_t i = 0; i < got; i++) free(blocks[i]);
    free(blocks);
}

// Disk free/total matching Finder & System Settings: uses
// volumeAvailableCapacityForImportantUsage (free + purgeable) and base bytes.
static void print_disk(void) {
    @autoreleasepool {
        NSURL *url = [NSURL fileURLWithPath:@"/"];
        NSError *err = nil;
        NSArray *keys = @[NSURLVolumeTotalCapacityKey,
                          NSURLVolumeAvailableCapacityForImportantUsageKey,
                          NSURLVolumeAvailableCapacityKey];
        NSDictionary *v = [url resourceValuesForKeys:keys error:&err];
        long long total = [v[NSURLVolumeTotalCapacityKey] longLongValue];
        long long avail = [v[NSURLVolumeAvailableCapacityForImportantUsageKey] longLongValue];
        if (avail <= 0) avail = [v[NSURLVolumeAvailableCapacityKey] longLongValue];
        long long used = total > avail ? total - avail : 0;
        printf("{\"total\":%lld,\"avail\":%lld,\"used\":%lld}\n", total, avail, used);
    }
}

int main(int argc, char **argv) {
    const char *cmd = argc > 1 ? argv[1] : "stats";
    mem_t m;

    if (strcmp(cmd, "disk") == 0) {
        print_disk();
        return 0;
    }

    if (strcmp(cmd, "stats") == 0) {
        if (read_mem(&m) != 0) { fprintf(stderr, "stat failed\n"); return 1; }
        print_stats(&m);
        printf("\n");
        return 0;
    }

    if (strcmp(cmd, "free") == 0) {
        mem_t before, after;
        if (read_mem(&before) != 0) { fprintf(stderr, "stat failed\n"); return 1; }
        free_ram(&before);
        // Give the kernel a moment to settle reclaimed pages.
        usleep(400000);
        if (read_mem(&after) != 0) { fprintf(stderr, "stat failed\n"); return 1; }
        // Freed = how much the inactive + cached footprint shrank — the pages the
        // pressure pass actually reclaimed (evicted file cache + retired inactive
        // pages). This is the stable, measurable result of the pass.
        uint64_t fb = before.inactive + before.cached;
        uint64_t fa = after.inactive + after.cached;
        uint64_t freed = fb > fa ? fb - fa : 0;
        printf("{\"before\":%llu,\"after\":%llu,\"freed\":%llu,\"stats\":",
               before.available, after.available, freed);
        print_stats(&after);
        printf("}\n");
        return 0;
    }

    fprintf(stderr, "usage: macmem [stats|free|disk]\n");
    return 2;
}
