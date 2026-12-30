import { useEffect, useMemo, useRef, useState } from "react";
import ForceGraph2D, { type ForceGraphMethods, type NodeObject } from "react-force-graph-2d";
import { forceCollide, forceX, forceY } from "d3-force-3d";
import data from "../data/oxford/oxford.json";

/**
 * Oxford's professors by research theme (?oxford): a map (themes as hubs, each professor linked to their themes) and an
 * overview (one card per theme with its professors). The data comes from the departments' own people pages, collected
 * once (src/data/oxford/oxford.json); themes are the departments' own, where a profile names none it was assigned by
 * its research interests ("assigned").
 */

type Person = {
    id: string; name: string; title: string; rank: "professor" | "associate" | "emeritus" | "other";
    themes: string[]; assigned?: boolean; photo: string; url: string; bio: string; interests: string[];
};
type Theme = { id: string; name: string };
type Department = { id: string; name: string; nameEn: string; themes: Theme[]; people: Person[] };

const departments: Department[] = (data.divisions as { departments: Department[] }[]).flatMap((division) => division.departments);

const PALETTE = ["#e8590c", "#1c7ed6", "#2f9e44", "#ae3ec9", "#f08c00", "#0c8599", "#d6336c", "#5f3dc4", "#74b816", "#1971c2", "#c2255c", "#099268", "#e67700", "#7048e8", "#364fc7"];
const RANK: Record<Person["rank"], string> = { professor: "Professor", associate: "Associate Professor", emeritus: "Emeritus", other: "" };

type GraphNode = NodeObject & { kind: "theme" | "person"; key: string; label: string; color: string; size: number; person?: Person };

const images = new Map<string, HTMLImageElement>();
function photo(url: string) {
    if (!url) return null;
    let image = images.get(url);
    if (!image) {
        image = new Image();
        image.referrerPolicy = "no-referrer";
        image.src = url;
        images.set(url, image);
    }
    return image.complete && image.naturalWidth ? image : null;
}

export default function OxfordPage() {
    const [departmentId, setDepartmentId] = useState(departments[0].id);
    const department = departments.find((item) => item.id === departmentId)!;
    const [view, setView] = useState<"map" | "cards">("map");
    const [query, setQuery] = useState("");
    const [theme, setTheme] = useState<string | null>(null);
    const [selected, setSelected] = useState<Person | null>(null);
    const graph = useRef<ForceGraphMethods<GraphNode> | undefined>(undefined);
    const box = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState({ width: 800, height: 600 });

    useEffect(() => { document.title = "Oxford – Professoren nach Themen"; }, []);
    useEffect(() => {
        const element = box.current;
        if (!element) return;
        const observer = new ResizeObserver(() => setSize({ width: element.clientWidth, height: element.clientHeight }));
        observer.observe(element);
        return () => observer.disconnect();
    }, [view]);

    const colors = useMemo(() => new Map(department.themes.map((item, index) => [item.id, PALETTE[index % PALETTE.length]])), [department]);
    const themeName = (id: string) => department.themes.find((item) => item.id === id)?.name ?? id;
    const matches = (person: Person) => {
        const text = query.trim().toLowerCase();
        return !text || [person.name, person.title, ...person.interests, ...person.themes.map(themeName)].some((value) => value.toLowerCase().includes(text));
    };
    const highlighted = (person: Person) => matches(person) && (!theme || person.themes.includes(theme));

    const graphData = useMemo(() => {
        const nodes: GraphNode[] = department.themes.map((item) => ({
            id: `t:${item.id}`, kind: "theme", key: item.id, label: item.name, color: colors.get(item.id)!,
            size: 12 + Math.sqrt(department.people.filter((person) => person.themes.includes(item.id)).length) * 4,
        }));
        const links: { source: string; target: string; color: string }[] = [];
        for (const person of department.people) {
            nodes.push({ id: `p:${person.id}`, kind: "person", key: person.id, label: person.name, color: colors.get(person.themes[0])!, size: 9, person });
            for (const item of person.themes) links.push({ source: `p:${person.id}`, target: `t:${item}`, color: colors.get(item)! });
        }
        return { nodes, links };
    }, [department, colors]);

    useEffect(() => {
        const force = graph.current;
        if (!force) return;
        force.d3Force("charge")?.strength((node: GraphNode) => node.kind === "theme" ? -1400 : -90);
        force.d3Force("link")?.distance((link: { target: GraphNode }) => 45 + link.target.size * 2).strength(0.3);
        // Themes nobody shares with another theme would drift away: everything is pulled gently to the middle.
        force.d3Force("x", forceX(0).strength(0.07));
        force.d3Force("y", forceY(0).strength(0.07));
        force.d3Force("collide", forceCollide((node: GraphNode) => node.kind === "theme" ? node.size + 48 : node.size + 2));
        force.d3ReheatSimulation();
    }, [graphData, view]);

    const counts = new Map(department.themes.map((item) => [item.id, department.people.filter((person) => person.themes.includes(item.id)).length]));
    const shown = department.people.filter(highlighted);

    return (
        <div className="oxPage">
            <header className="oxHeader">
                <div>
                    <h1>Oxford · Professoren nach Forschungsthemen</h1>
                    <p>
                        {department.nameEn}: {department.people.length} Professorinnen und Professoren in {department.themes.length} Themen.
                        Quelle: die Personenseiten des Departments (Stand {data.collected}).
                    </p>
                </div>
                <div className="oxControls">
                    <select value={departmentId} onChange={(event) => { setDepartmentId(event.target.value); setTheme(null); setSelected(null); }}>
                        {departments.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                    <input type="search" placeholder="Name, Thema, Forschung …" value={query} onChange={(event) => setQuery(event.target.value)} />
                    <div className="oxTabs">
                        <button type="button" className={view === "map" ? "isOn" : ""} onClick={() => setView("map")}>Karte</button>
                        <button type="button" className={view === "cards" ? "isOn" : ""} onClick={() => setView("cards")}>Übersicht</button>
                    </div>
                </div>
            </header>
            <div className="oxBody">
                <nav className="oxThemes">
                    <button type="button" className={!theme ? "isOn" : ""} onClick={() => setTheme(null)}>Alle Themen <span>{department.people.length}</span></button>
                    {department.themes.map((item) => (
                        <button key={item.id} type="button" className={theme === item.id ? "isOn" : ""} style={{ "--theme": colors.get(item.id) } as React.CSSProperties}
                            onClick={() => setTheme(theme === item.id ? null : item.id)} title={item.id}>
                            <i />{item.name} <span>{counts.get(item.id)}</span>
                        </button>
                    ))}
                </nav>
                {view === "map" ? (
                    <div className="oxMap" ref={box}>
                        <ForceGraph2D<GraphNode>
                            ref={graph}
                            width={size.width}
                            height={size.height}
                            graphData={graphData}
                            backgroundColor="#0f1115"
                            cooldownTicks={300}
                            autoPauseRedraw={false}
                            onEngineStop={() => graph.current?.zoomToFit(400, 40)}
                            linkColor={(link) => {
                                const source = link.source as GraphNode;
                                const target = link.target as GraphNode;
                                const lit = source.person && highlighted(source.person) && (!theme || target.key === theme);
                                return lit ? `${(link as { color: string }).color}aa` : "#ffffff10";
                            }}
                            linkWidth={(link) => (link.source as GraphNode).person === selected ? 2.5 : 1}
                            nodeLabel={(node) => node.kind === "person" ? `${node.label} – ${node.person!.title}` : `${node.label} (${counts.get(node.key)})`}
                            onNodeClick={(node) => {
                                if (node.kind === "theme") setTheme(theme === node.key ? null : node.key);
                                else setSelected(node.person!);
                            }}
                            onBackgroundClick={() => setSelected(null)}
                            nodeCanvasObject={(node, context, scale) => {
                                const x = node.x ?? 0;
                                const y = node.y ?? 0;
                                if (node.kind === "theme") {
                                    const dim = theme && theme !== node.key;
                                    context.globalAlpha = dim ? 0.3 : 1;
                                    context.beginPath();
                                    context.arc(x, y, node.size, 0, 2 * Math.PI);
                                    context.fillStyle = node.color;
                                    context.fill();
                                    const font = Math.max(12 / scale, 4.5);
                                    context.font = `700 ${font}px system-ui, sans-serif`;
                                    context.textAlign = "center";
                                    context.textBaseline = "top";
                                    context.lineWidth = 3 / scale;
                                    context.strokeStyle = "#0f1115";
                                    context.strokeText(node.label, x, y + node.size + 2);
                                    context.fillStyle = "#fff";
                                    context.fillText(node.label, x, y + node.size + 2);
                                    context.globalAlpha = 1;
                                    return;
                                }
                                const person = node.person!;
                                const lit = highlighted(person);
                                context.globalAlpha = lit ? 1 : 0.15;
                                const radius = person === selected ? node.size * 1.6 : node.size;
                                const image = photo(person.photo);
                                context.save();
                                context.beginPath();
                                context.arc(x, y, radius, 0, 2 * Math.PI);
                                context.closePath();
                                if (image) {
                                    context.clip();
                                    context.drawImage(image, x - radius, y - radius, radius * 2, radius * 2);
                                } else {
                                    context.fillStyle = "#2a2f3a";
                                    context.fill();
                                }
                                context.restore();
                                context.beginPath();
                                context.arc(x, y, radius, 0, 2 * Math.PI);
                                context.lineWidth = person.rank === "emeritus" ? 1 : 2;
                                context.setLineDash(person.rank === "emeritus" ? [2, 1.5] : []);
                                context.strokeStyle = node.color;
                                context.stroke();
                                context.setLineDash([]);
                                if (lit && (scale > 1.3 || person === selected || theme || (query && matches(person)))) {
                                    const font = Math.max(10 / scale, 2.5);
                                    context.font = `500 ${font}px system-ui, sans-serif`;
                                    context.textAlign = "center";
                                    context.textBaseline = "top";
                                    context.fillStyle = "#e9ecef";
                                    context.fillText(person.name, x, y + radius + 1.5);
                                }
                                context.globalAlpha = 1;
                            }}
                            nodePointerAreaPaint={(node, color, context) => {
                                context.fillStyle = color;
                                context.beginPath();
                                context.arc(node.x ?? 0, node.y ?? 0, node.size + 2, 0, 2 * Math.PI);
                                context.fill();
                            }}
                        />
                        <p className="oxHint">Ziehen und zoomen · Klick auf ein Thema hebt seine Professoren hervor · Klick auf eine Person zeigt ihr Profil · gestrichelter Rand: emeritiert</p>
                    </div>
                ) : (
                    <div className="oxCards">
                        {department.themes.filter((item) => !theme || item.id === theme).map((item) => {
                            const members = shown.filter((person) => person.themes.includes(item.id));
                            if (!members.length) return null;
                            return (
                                <section key={item.id} className="oxCard" style={{ "--theme": colors.get(item.id) } as React.CSSProperties}>
                                    <h2>{item.name} <span>{members.length}</span></h2>
                                    <small>{item.id}</small>
                                    <ul>
                                        {members.map((person) => (
                                            <li key={person.id}>
                                                <button type="button" onClick={() => setSelected(person)} className={selected === person ? "isOn" : ""}>
                                                    {person.photo ? <img src={person.photo} alt="" referrerPolicy="no-referrer" loading="lazy" /> : <span className="oxNoPhoto" />}
                                                    <span><strong>{person.name}</strong><em>{RANK[person.rank]}</em></span>
                                                </button>
                                            </li>
                                        ))}
                                    </ul>
                                </section>
                            );
                        })}
                    </div>
                )}
                {selected && (
                    <aside className="oxProfile">
                        <button type="button" className="oxClose" onClick={() => setSelected(null)} aria-label="Schließen">×</button>
                        {selected.photo && <img src={selected.photo} alt="" referrerPolicy="no-referrer" />}
                        <h2>{selected.name}</h2>
                        <p className="oxTitle">{selected.title}</p>
                        <div className="oxTags">
                            {selected.themes.map((item) => (
                                <button key={item} type="button" style={{ "--theme": colors.get(item) } as React.CSSProperties} onClick={() => setTheme(item)}>{themeName(item)}</button>
                            ))}
                        </div>
                        {selected.assigned && <p className="oxNote">Im Profil ist kein Thema angegeben; nach den Forschungsinteressen zugeordnet.</p>}
                        {selected.interests.length > 0 && <p className="oxInterests"><b>Forschung:</b> {selected.interests.join(" · ")}</p>}
                        {selected.bio && <p className="oxBio">{selected.bio}</p>}
                        <a href={selected.url} target="_blank" rel="noreferrer">Profil in Oxford öffnen ↗</a>
                    </aside>
                )}
            </div>
        </div>
    );
}
