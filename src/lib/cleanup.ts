/** What to delete of an object tree, so that no settings of other adapters are lost */
export interface DeletionPlan {
    /** Nothing is kept: the whole tree can be deleted at once */
    all: boolean;
    /** The objects to delete one by one (if not `all`) */
    remove: string[];
    /** The states with settings of other adapters (`common.custom`) */
    kept: string[];
}

/** True if other adapters (history, sql, influxdb, ...) have settings for the object */
export function hasCustom(obj: { common?: { custom?: unknown } } | null | undefined): boolean {
    const custom = obj?.common?.custom as Record<string, unknown> | null | undefined;
    return !!custom && typeof custom === 'object' && Object.values(custom).some(setting => !!setting);
}

/**
 * Plans the deletion of an object tree: the objects with `common.custom` stay, and so do the objects above them
 * (device, channel), so that the tree stays valid.
 *
 * @param rootId the full ID of the object to delete
 * @param objects the object itself and all objects below it, by full ID
 */
export function planDeletion(
    rootId: string,
    objects: Record<string, { common?: { custom?: unknown } } | null | undefined>,
): DeletionPlan {
    const ids = Object.keys(objects);
    const kept = ids.filter(id => hasCustom(objects[id]));
    if (!kept.length) {
        return { all: true, remove: [], kept };
    }
    const keep = new Set<string>();
    for (const id of kept) {
        for (let parent = id; parent.length >= rootId.length; parent = parent.replace(/\.[^.]+$/, '')) {
            keep.add(parent);
            if (!parent.includes('.')) {
                break;
            }
        }
    }
    return { all: false, remove: ids.filter(id => !keep.has(id)), kept };
}
