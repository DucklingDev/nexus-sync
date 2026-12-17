package registry

import (
	"archive/zip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"unicode/utf8"
)

const splitNavigation = `<meta name="nexus-navigation" content="panel-settings">`

type ConsoleModule struct {
	SplitNavigation bool   `json:"splitNavigation,omitempty"`
	PluginID        string `json:"pluginId"`
	Version         string `json:"version"`
	Title           string `json:"title"`
	Icon            string `json:"icon"`
	Digest          string `json:"digest"`
	Document        string `json:"document,omitempty"`
}

// Read one plugin root, allowing a Finder-created wrapping directory.
// Never flatten console/styles.css into the Obsidian bundle.
func readPackage(z *zip.Reader) (map[string][]byte, error) {
	var root string
	found := false
	entries := map[string]*zip.File{}
	for _, f := range z.File {
		if f.FileInfo().IsDir() {
			continue
		}
		name := strings.TrimPrefix(strings.ReplaceAll(f.Name, "\\", "/"), "./")
		if strings.HasPrefix(name, "__MACOSX/") {
			continue
		}
		if path.IsAbs(name) || path.Clean(name) != name || strings.HasPrefix(name, "../") || entries[name] != nil {
			return nil, fmt.Errorf("压缩包路径无效或重复：%s", name)
		}
		entries[name] = f
		if path.Base(name) == "manifest.json" {
			if found {
				return nil, errors.New("只允许一个插件清单")
			}
			root = strings.TrimSuffix(name, "manifest.json")
			found = true
		}
	}
	if !found {
		return nil, errors.New("缺少 manifest.json")
	}
	out := map[string][]byte{}
	for _, name := range []string{"manifest.json", "main.js", "styles.css", "console/index.html", "console/index.js", "console/styles.css"} {
		f := entries[root+name]
		if f == nil {
			continue
		}
		limit := int64(30 << 20)
		if strings.HasPrefix(name, "console/") {
			limit = 2 << 20
		}
		rc, err := f.Open()
		if err != nil {
			return nil, err
		}
		data, err := io.ReadAll(io.LimitReader(rc, limit+1))
		rc.Close()
		if err != nil {
			return nil, err
		}
		if int64(len(data)) > limit {
			return nil, fmt.Errorf("%s 超出大小限制", name)
		}
		out[name] = data
	}
	return out, nil
}

func readModule(manifest []byte, files map[string][]byte) (*ConsoleModule, error) {
	var cfg struct {
		Nexus struct {
			Console struct {
				Enabled            bool
				Title, Icon, Entry string
			}
		}
	}
	if err := json.Unmarshal(manifest, &cfg); err != nil {
		return nil, err
	}
	c := cfg.Nexus.Console
	if !c.Enabled {
		return nil, nil
	}
	c.Title = strings.TrimSpace(c.Title)
	if c.Entry != "console/index.html" || c.Title == "" || len([]rune(c.Title)) > 32 || len(c.Icon) > 64 {
		return nil, errors.New("请检查 nexus.console 的 title、icon 和 entry")
	}
	html := string(files[c.Entry])
	if strings.TrimSpace(html) == "" || !utf8.ValidString(html) {
		return nil, errors.New("缺少有效的 console/index.html")
	}
	for _, asset := range []struct{ name, mime string }{{"styles.css", "text/css"}, {"index.js", "text/javascript"}} {
		if data := files["console/"+asset.name]; len(data) > 0 {
			attr := "src"
			if asset.name == "styles.css" {
				attr = "href"
			}
			url := "data:" + asset.mime + ";base64," + base64.StdEncoding.EncodeToString(data)
			for _, q := range []string{"\"", "'"} {
				for _, prefix := range []string{"", "./"} {
					ref := attr + "=" + q + prefix + asset.name + q
					if len(html)+strings.Count(html, ref)*len(url) > 8<<20 {
						return nil, errors.New("插件管理页展开后不能超过 8 MiB")
					}
					html = strings.ReplaceAll(html, ref, attr+"="+q+url+q)
				}
			}
		}
	}
	return &ConsoleModule{Title: c.Title, Icon: c.Icon, Document: html, Digest: sha256Hex([]byte(html))}, nil
}

const activeModules = ` FROM console_modules c JOIN plugins p ON p.plugin_id=c.plugin_id
 WHERE p.global_enabled=1 AND c.version=COALESCE(NULLIF(p.active_stable_version,''),p.active_dev_version)`

func (s *Service) ConsoleModules(ctx context.Context) ([]ConsoleModule, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT c.plugin_id,c.version,c.title,c.icon,c.digest,substr(c.document,1,?)=?"+activeModules+" ORDER BY c.plugin_id", len(splitNavigation), splitNavigation)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ConsoleModule{}
	for rows.Next() {
		var m ConsoleModule
		if err := rows.Scan(&m.PluginID, &m.Version, &m.Title, &m.Icon, &m.Digest, &m.SplitNavigation); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}
func (s *Service) ConsoleDocument(ctx context.Context, id, digest string) (string, error) {
	var doc string
	err := s.db.QueryRowContext(ctx, "SELECT c.document"+activeModules+" AND c.plugin_id=? AND c.digest=?", id, digest).Scan(&doc)
	if err == nil && sha256Hex([]byte(doc)) != digest {
		return "", errors.New("console digest mismatch")
	}
	return doc, err
}
func (s *Service) ConsoleActive(ctx context.Context, id, digest string) bool {
	var one int
	return s.db.QueryRowContext(ctx, "SELECT 1"+activeModules+" AND c.plugin_id=? AND c.digest=?", id, digest).Scan(&one) == nil
}
