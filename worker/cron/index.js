const jobs = new Map([
    ["*/5 * * * *", "scheduled-posts"],
    ["7 * * * *", "contests"],
    ["0 9 * * SUN", "weekly-digest"],
]);

export default {
    async scheduled(event, env) {
        const job = jobs.get(event.cron);
        if (!job) return;
        if (!env.CRON_SECRET) throw new Error("CRON_SECRET is not configured");

        const baseUrl = env.AUTOMATION_APP_URL || env.APP_URL || "https://lixblogs.pages.dev";
        const response = await fetch(new URL(`/api/cron/${job}`, baseUrl), {
            headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
            redirect: "manual",
        });
        if (!response.ok) throw new Error(`${job} cron returned HTTP ${response.status}`);

        console.log(`${job} cron result:`, await response.json());
    },
};
