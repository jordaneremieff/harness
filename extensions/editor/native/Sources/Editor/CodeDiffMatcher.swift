/// Finds ordered equal rows in interned text without unbounded search over edit paths.
struct CodeDiffMatcher {
    struct Change {
        let old: Range<Int>
        let new: Range<Int>
    }

    private struct Match {
        let old: Int
        let new: Int
        let count: Int
    }

    private enum AnchorPass { case rare, repeated, none }

    private(set) var budget: Int
    let depth: Int

    init(budget: Int, depth: Int) {
        self.budget = budget
        self.depth = depth
    }

    mutating func changes(from old: [Int], to new: [Int]) -> [Change] {
        var result: [Change] = []
        collect(old, old.indices, new, new.indices, .rare, into: &result)
        return result
    }

    private mutating func collect(_ old: [Int], _ a: Range<Int>, _ new: [Int], _ b: Range<Int>,
                                  _ pass: AnchorPass, into result: inout [Change]) {
        if Task.isCancelled { return }
        var first = a.lowerBound, second = b.lowerBound
        var endOld = a.upperBound, endNew = b.upperBound
        while first < endOld, second < endNew, old[first] == new[second] {
            if first & 1023 == 0, Task.isCancelled { return }
            first += 1; second += 1
        }
        while endOld > first, endNew > second, old[endOld - 1] == new[endNew - 1] {
            if endOld & 1023 == 0, Task.isCancelled { return }
            endOld -= 1; endNew -= 1
        }
        let a = first..<endOld, b = second..<endNew
        if a.isEmpty || b.isEmpty || (a.count == 1 && b.count == 1) {
            if !a.isEmpty || !b.isEmpty { result.append(Change(old: a, new: b)) }
            return
        }
        if let runs = shortestMatches(old, a, new, b) {
            for match in runs {
                if match.old > first || match.new > second {
                    result.append(Change(old: first..<match.old, new: second..<match.new))
                }
                first = match.old + match.count
                second = match.new + match.count
            }
            if first < endOld || second < endNew { result.append(Change(old: first..<endOld, new: second..<endNew)) }
            return
        }
        // Prefer uncommon anchors. If repeated context remains, match ordered occurrences
        // there instead of declaring the whole region changed when the exact search runs out.
        let rare = pass == .rare ? Self.anchors(old, a, new, b, allowFrequent: false) : []
        let anchors = !rare.isEmpty ? rare : pass == .none ? [] : Self.anchors(old, a, new, b, allowFrequent: true)
        let next: AnchorPass = rare.isEmpty ? .none : .repeated
        if anchors.isEmpty { result.append(Change(old: a, new: b)); return }
        for anchor in anchors {
            if Task.isCancelled { return }
            collect(old, first..<anchor.old, new, second..<anchor.new, next, into: &result)
            first = anchor.old + 1
            second = anchor.new + 1
        }
        collect(old, first..<endOld, new, second..<endNew, next, into: &result)
    }

    private mutating func shortestMatches(_ old: [Int], _ a: Range<Int>, _ new: [Int], _ b: Range<Int>) -> [Match]? {
        let limit = min(depth, a.count + b.count)
        guard budget > 0, abs(a.count - b.count) <= limit else { return nil }
        // Myers' frontier stores the furthest point for each diagonal and edit depth.
        let center = limit + 1
        var frontier = Array(repeating: 0, count: 2 * center + 1)
        var trace: [[Int]] = []
        for d in 0...limit {
            if Task.isCancelled { return nil }
            trace.append(frontier)
            for diagonal in stride(from: -d, through: d, by: 2) {
                guard budget > 0 else { return nil }
                budget -= 1
                let slot = center + diagonal
                let down = diagonal == -d || (diagonal != d && frontier[slot - 1] < frontier[slot + 1])
                var x = down ? frontier[slot + 1] : frontier[slot - 1] + 1
                var y = x - diagonal
                while x < a.count, y < b.count, old[a.lowerBound + x] == new[b.lowerBound + y] {
                    x += 1; y += 1; budget -= 1
                    if budget <= 0 || (budget & 1023 == 0 && Task.isCancelled) { return nil }
                }
                frontier[slot] = x
                if x >= a.count, y >= b.count { return Self.matches(trace, center: center, old: a, new: b) }
            }
        }
        return nil
    }

    private static func matches(_ trace: [[Int]], center: Int, old: Range<Int>, new: Range<Int>) -> [Match] {
        var x = old.count, y = new.count
        var result: [Match] = []
        for d in trace.indices.reversed() {
            let previous = trace[d], diagonal = x - y, slot = center + diagonal
            let down = diagonal == -d || (diagonal != d && previous[slot - 1] < previous[slot + 1])
            let priorDiagonal = diagonal + (down ? 1 : -1)
            let priorX = previous[center + priorDiagonal]
            let priorY = priorX - priorDiagonal
            let count = min(x - priorX, y - priorY)
            if count > 0 { result.append(Match(old: old.lowerBound + x - count, new: new.lowerBound + y - count, count: count)) }
            x = priorX
            y = priorY
        }
        return result.reversed()
    }

    private static func anchors(_ old: [Int], _ a: Range<Int>, _ new: [Int], _ b: Range<Int>, allowFrequent: Bool) -> [Match] {
        var counts: [Int: Int] = [:], positions: [Int: [Int]] = [:]
        for index in a {
            if index & 1023 == 0, Task.isCancelled { return [] }
            counts[old[index], default: 0] += 1
        }
        for index in b {
            if index & 1023 == 0, Task.isCancelled { return [] }
            if counts[new[index]] != nil { positions[new[index], default: []].append(index) }
        }
        var tails: [Int] = [], chains: [(match: Match, previous: Int?)] = [], ranks: [Int: Int] = [:]
        func place(_ from: Int, _ to: Int) {
            var lower = 0, upper = tails.count
            while lower < upper {
                let middle = (lower + upper) / 2
                if chains[tails[middle]].match.new < to { lower = middle + 1 }
                else { upper = middle }
            }
            if lower < tails.count, chains[tails[lower]].match.new == to { return }
            let previous = lower > 0 ? tails[lower - 1] : nil
            if lower == tails.count { tails.append(chains.count) }
            else { tails[lower] = chains.count }
            chains.append((Match(old: from, new: to, count: 1), previous))
        }
        for index in a {
            if index & 1023 == 0, Task.isCancelled { return [] }
            let value = old[index]
            guard let items = positions[value], let count = counts[value] else { continue }
            if count <= 4, items.count <= 4 {
                // Reverse the candidates so one old row cannot extend its own chain.
                for item in items.reversed() { place(index, item) }
            } else if allowFrequent {
                let rank = ranks[value, default: 0]
                ranks[value] = rank + 1
                // Sample by occurrence order to avoid a quadratic set of equal pairs.
                place(index, items[rank * (items.count - 1) / max(1, count - 1)])
            }
        }
        var result: [Match] = [], last = tails.last
        while let index = last {
            if result.count & 1023 == 0, Task.isCancelled { return [] }
            result.append(chains[index].match)
            last = chains[index].previous
        }
        return result.reversed()
    }
}
