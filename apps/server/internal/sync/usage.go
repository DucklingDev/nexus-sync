package sync

import "context"

// StorageUsage attributes shared content once, prioritizing live files over
// plugin packages and history. Unreferenced objects include pending uploads.
func (s *Service) StorageUsage(ctx context.Context) (map[string]int64, error) {
	rows, err := s.db.QueryContext(ctx, `
 SELECT sha256, MIN(priority) FROM (
 SELECT sha256,1 AS priority FROM files WHERE deleted=0
 UNION ALL SELECT main_js_sha256,2 FROM plugin_releases
 UNION ALL SELECT manifest_sha256,2 FROM plugin_releases
 UNION ALL SELECT styles_css_sha256,2 FROM plugin_releases
 UNION ALL SELECT sha256,3 FROM file_versions WHERE deleted=0
 ) WHERE sha256<>'' GROUP BY sha256`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	categories := map[string]string{}
	for rows.Next() {
		var hash string
		var priority int
		if err := rows.Scan(&hash, &priority); err != nil {
			return nil, err
		}
		categories[hash] = [...]string{"", "files", "plugins", "history"}[priority]
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return s.blobs.BytesByCategory(categories)
}
